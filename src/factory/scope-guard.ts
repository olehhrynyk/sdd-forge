import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runCommand } from "../run-command.ts";
import { scanContentForSecrets } from "../secret-scanner.ts";
import type { PrSizeBudgetConfig, SddTask } from "../types.ts";
import { listHeldProjectFiles, listHeldUserFiles, revertWorkerEdit } from "./user-changes.ts";

export interface WaveOutputPathCollision {
  waveIndex: number;
  path: string;
  taskIds: string[];
}

export interface WaveCollisionAuditResult {
  ok: boolean;
  collisions: WaveOutputPathCollision[];
}

export interface DiffFileChange {
  path: string;
  kind: "added" | "modified" | "deleted";
}

export interface ScopeViolation {
  kind: "out_of_scope" | "immutable_governance" | "undeclared_test_deletion" | "secret_leak" | "unauthorized_mutation";
  path: string;
  detail: string;
}

export interface WorktreeScopeAuditResult {
  ok: boolean;
  changedFiles: DiffFileChange[];
  violations: ScopeViolation[];
}

export interface WorkspaceMutationSnapshot {
  rootDir: string;
  capturedAt: string;
  isGitRepo: boolean;
  files: Map<string, string>;
}

export interface UnauthorizedMutationResult {
  ok: boolean;
  accessMode: "readonly" | "verify";
  changedFiles: DiffFileChange[];
  violations: ScopeViolation[];
  revertedPaths: string[];
}

export type PreImplementationStage = "discovery" | "requirements" | "specification" | "planning";

export const PRE_IMPLEMENTATION_STAGES: ReadonlySet<string> = new Set<PreImplementationStage>([
  "discovery",
  "requirements",
  "specification",
  "planning",
]);

export interface QuarantinedFileRecord {
  original: string;
  quarantinedTo: string;
}

export interface PreImplementationMutationResult {
  ok: boolean;
  stage: string;
  changedFiles: DiffFileChange[];
  violations: ScopeViolation[];
  revertedPaths: string[];
  quarantinedPaths: QuarantinedFileRecord[];
}

const IMMUTABLE_GOVERNANCE_PATHS = new Set([
  ".sdd/config.yaml",
  ".sdd/constitution.md",
  ".sdd/truth-map.md",
  ".sdd/tools.yaml",
  ".mcp.json",
]);

const IMMUTABLE_GOVERNANCE_PREFIXES = [".sdd/prs/", ".sdd/goals/", ".claude/"];

/** Every file and folder that no agent may change, from the top of the project and without a slash at the end. */
export const IMMUTABLE_GOVERNANCE_TARGETS: readonly string[] = [...IMMUTABLE_GOVERNANCE_PATHS, ...IMMUTABLE_GOVERNANCE_PREFIXES.map((prefix) => prefix.slice(0, -1))];

/**
 * A path in the one spelling that protected names are compared in. macOS and Windows take `.CLAUDE/settings.json` for
 * `.claude/settings.json`, and macOS also other letters that Unicode says are the same: the long s, the Kelvin sign, the
 * sharp s, and both forms of an accent.
 */
export function foldProtectedPath(p: string): string {
  // Uppercasing first folds long s and expands sharp s. NFC also maps the Kelvin sign to K.
  return p.normalize("NFC").toUpperCase().toLowerCase().replaceAll("ß", "ss").replaceAll("ς", "σ").normalize("NFC");
}

const IGNORED_WALK_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "venv",
  ".next",
]);

const EPHEMERAL_PREFIXES = [
  ".sdd/audit/",
  ".sdd/slices/",
  ".sdd/cache/",
  ".sdd/worktrees/",
  ".sdd/backup/",
  "__pycache__/",
  ".pytest_cache/",
  ".mypy_cache/",
  ".ruff_cache/",
];

const VERIFY_PROTECTED_EXACT = new Set([
  ".sdd/config.yaml",
  ".sdd/constitution.md",
  ".sdd/truth-map.md",
  ".sdd/spec.md",
  ".sdd/design.md",
  ".sdd/tools.yaml",
  "odps.yaml",
  "package.json",
  "pyproject.toml",
]);

const VERIFY_PROTECTED_PREFIXES = [
  "src/",
  "tests/",
  "scripts/",
  "contracts/",
  "openspec/",
  "schemas/",
  "skills/",
  "adapters/",
];

const PRE_IMPL_ALLOWED_EXACT = new Set(["odps.yaml"]);

const PRE_IMPL_ALLOWED_PREFIXES = [
  ".sdd/",
  "docs/",
  "openspec/",
  ".specify/",
  "specs/",
  ".kiro/",
  "contracts/",
  ".agents/",
  ".agent/",
];

export function isImmutableGovernancePath(rel: string, extraProtectedPaths?: string[]): boolean {
  // On macOS and Windows `.sdd/Truth-Map.md` is the same file. One that does not exist yet could be forged that way
  const norm = foldProtectedPath(normalizeScopePath(rel));
  if (!norm) return false;
  if (IMMUTABLE_GOVERNANCE_PATHS.has(norm)) return true;
  if (IMMUTABLE_GOVERNANCE_PREFIXES.some((prefix) => norm === prefix.slice(0, -1) || norm.startsWith(prefix))) {
    return true;
  }
  if (extraProtectedPaths && extraProtectedPaths.length > 0 && matchesAllowedOutputPath(norm, extraProtectedPaths.map(foldProtectedPath))) {
    return true;
  }
  return false;
}

function isPreImplementationAllowedPath(rel: string): boolean {
  const norm = normalizeScopePath(rel);
  if (!norm) return true;
  if (isImmutableGovernancePath(norm)) return false;
  if (PRE_IMPL_ALLOWED_EXACT.has(norm)) return true;
  return PRE_IMPL_ALLOWED_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

export function normalizeScopePath(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
}

function isEphemeralPath(rel: string): boolean {
  const norm = normalizeScopePath(rel);
  if (!norm) return true;
  if (norm.endsWith(".pyc") || norm.endsWith(".pyo")) return true;
  return EPHEMERAL_PREFIXES.some((prefix) => norm === prefix.slice(0, -1) || norm.startsWith(prefix));
}

export function isTestPath(rel: string): boolean {
  const norm = normalizeScopePath(rel);
  return (
    /(^|\/)(tests?|spec|__tests__)\//.test(norm) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/i.test(norm) ||
    /(^|\/)test_[^/]+\.py$/i.test(norm) ||
    /_(test|spec)\.(py|go|rb|exs|dart)$/i.test(norm) ||
    /Tests?\.(java|kt|cs|swift|php|scala)$/.test(norm)
  );
}

function isVerifyProtectedPath(rel: string): boolean {
  const norm = normalizeScopePath(rel);
  if (isImmutableGovernancePath(norm)) return true;
  if (VERIFY_PROTECTED_EXACT.has(norm)) return true;
  return VERIFY_PROTECTED_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

function globToRegExp(pattern: string): RegExp {
  const norm = normalizeScopePath(pattern);
  let regex = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        i++;
        if (norm[i + 1] === "/") {
          i++;
          regex += "(?:.*/)?";
        } else {
          regex += ".*";
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesAllowedOutputPath(relPath: string, allowedPatterns: string[]): boolean {
  const norm = normalizeScopePath(relPath);
  for (const rawPattern of allowedPatterns) {
    const pat = normalizeScopePath(rawPattern);
    if (!pat) continue;
    if (pat.includes("*") || pat.includes("?")) {
      if (globToRegExp(pat).test(norm)) return true;
    } else if (norm === pat || norm.startsWith(`${pat}/`)) {
      return true;
    }
  }
  return false;
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const proc = runCommand(["git", ...args], { cwd });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function hashFileFingerprint(fullPath: string): string {
  const stat = fs.statSync(fullPath);
  // Avoid hashing huge binary fixtures; size+mtime still detects mutations deterministically
  if (stat.size > 5 * 1024 * 1024) {
    return `stat:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  }
  const buf = fs.readFileSync(fullPath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function walkWorkspaceFiles(rootDir: string): Map<string, string> {
  const files = new Map<string, string>();
  if (!fs.existsSync(rootDir)) return files;

  const walk = (cur: string, relPrefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_WALK_DIRS.has(entry.name) || isEphemeralPath(rel)) continue;
        walk(path.join(cur, entry.name), rel);
      } else if (entry.isFile()) {
        const norm = normalizeScopePath(rel);
        if (isEphemeralPath(norm)) continue;
        try {
          files.set(norm, hashFileFingerprint(path.join(cur, entry.name)));
        } catch {
          // Ignore transient files disappearing mid-walk
        }
      }
    }
  };

  walk(rootDir, "");
  return files;
}

/**
 * Checks each concurrent execution wave from `computeTaskWaves()` for overlapping
 * normalized `output_paths` claimed by 2+ sibling tasks in the same wave.
 * Tasks in different sequential waves (ordered by `blocked_by`) do NOT collide.
 */
export function detectWaveOutputPathCollisions(waves: SddTask[][]): WaveCollisionAuditResult {
  const collisions: WaveOutputPathCollision[] = [];
  for (let i = 0; i < waves.length; i++) {
    const wave = waves[i] ?? [];
    if (wave.length < 2) continue;
    const ownersByPath = new Map<string, string[]>();
    for (const task of wave) {
      const seenInTask = new Set<string>();
      for (const rawOut of task.output_paths ?? []) {
        const norm = normalizeScopePath(rawOut);
        if (!norm || seenInTask.has(norm)) continue;
        seenInTask.add(norm);
        const list = ownersByPath.get(norm) ?? [];
        list.push(task.id);
        ownersByPath.set(norm, list);
      }
    }
    for (const [normPath, taskIds] of [...ownersByPath.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (taskIds.length > 1) {
        collisions.push({
          waveIndex: i + 1,
          path: normPath,
          taskIds: [...taskIds].sort(),
        });
      }
    }
  }
  return { ok: collisions.length === 0, collisions };
}

/**
 * Captures a deterministic pre-dispatch fingerprint snapshot of files under `rootDir`
 * for non-worktree / readonly / verify mutation audits.
 */
export function captureWorkspaceMutationSnapshot(rootDir: string): WorkspaceMutationSnapshot {
  const gitCheck = runGit(["rev-parse", "--is-inside-work-tree"], rootDir);
  return {
    rootDir: path.resolve(rootDir),
    capturedAt: new Date().toISOString(),
    isGitRepo: gitCheck.ok && gitCheck.stdout.trim() === "true",
    files: walkWorkspaceFiles(rootDir),
  };
}

export function listChangesSinceSnapshot(
  rootDir: string,
  before: WorkspaceMutationSnapshot,
): DiffFileChange[] {
  const after = walkWorkspaceFiles(rootDir);
  const changes: DiffFileChange[] = [];

  for (const [rel, afterHash] of after.entries()) {
    const prevHash = before.files.get(rel);
    if (prevHash === undefined) {
      changes.push({ path: rel, kind: "added" });
    } else if (prevHash !== afterHash) {
      changes.push({ path: rel, kind: "modified" });
    }
  }
  for (const rel of before.files.keys()) {
    if (!after.has(rel)) {
      changes.push({ path: rel, kind: "deleted" });
    }
  }

  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return trimmed;
}

/**
 * Lists added/modified/deleted files in a git worktree relative to `workDir`.
 * Handles monorepo subdirectories accurately via `git rev-parse --show-prefix`:
 * files inside `workDir` are stripped to project-relative paths, while files
 * outside `workDir` retain a `../<repo-rel>` prefix so they are caught as out-of-scope.
 */
export function listWorktreeGitChanges(workDir: string): DiffFileChange[] | null {
  const check = runGit(["rev-parse", "--is-inside-work-tree"], workDir);
  if (!check.ok || check.stdout.trim() !== "true") return null;

  const prefixRes = runGit(["rev-parse", "--show-prefix"], workDir);
  const rawPrefix = prefixRes.ok ? normalizeScopePath(prefixRes.stdout) : "";
  const prefixWithSlash = rawPrefix ? `${rawPrefix}/` : "";

  const status = runGit(["status", "--porcelain", "-uall"], workDir);
  if (!status.ok) return null;

  const toWorkDirRel = (repoRelRaw: string): string => {
    const repoRel = normalizeScopePath(unquoteGitPath(repoRelRaw));
    if (!prefixWithSlash) return repoRel;
    if (repoRel.startsWith(prefixWithSlash)) {
      return repoRel.slice(prefixWithSlash.length);
    }
    return `../${repoRel}`;
  };

  const byPath = new Map<string, DiffFileChange["kind"]>();
  for (const line of status.stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    const body = line.slice(3);
    if (xy.includes("R") || xy.includes("C")) {
      const arrowIdx = body.indexOf(" -> ");
      if (arrowIdx !== -1) {
        const oldPath = toWorkDirRel(body.slice(0, arrowIdx));
        const newPath = toWorkDirRel(body.slice(arrowIdx + 4));
        if (xy.includes("R")) byPath.set(oldPath, "deleted");
        byPath.set(newPath, "added");
        continue;
      }
    }
    const rel = toWorkDirRel(body);
    if (xy === "??" || xy.includes("A")) {
      byPath.set(rel, "added");
    } else if (xy.includes("D")) {
      byPath.set(rel, "deleted");
    } else {
      byPath.set(rel, "modified");
    }
  }

  return [...byPath.entries()]
    .map(([p, kind]) => ({ path: p, kind }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Mechanically audits actual files changed by an edit worker against declared `allowedOutputPaths`,
 * immutable governance files (`.sdd/config.yaml`, `.sdd/constitution.md`, `.sdd/truth-map.md`), undeclared test deletions,
 * and hardcoded secret leaks.
 */
export function auditWorktreeDiffScope(
  workDir: string,
  allowedOutputPaths: string[],
  opts?: {
    beforeSnapshot?: WorkspaceMutationSnapshot;
    precomputedChanges?: DiffFileChange[];
    extraProtectedPaths?: string[];
    allowAuditLogs?: boolean;
    scanSecrets?: boolean;
  },
): WorktreeScopeAuditResult {
  const allowAuditLogs = opts?.allowAuditLogs ?? true;
  const scanSecrets = opts?.scanSecrets ?? true;

  const rawChanges = opts?.precomputedChanges
    ? opts.precomputedChanges
    : opts?.beforeSnapshot
      ? listChangesSinceSnapshot(workDir, opts.beforeSnapshot)
      : (listWorktreeGitChanges(workDir) ?? []);

  const changedFiles = rawChanges.filter((c) => !(allowAuditLogs && isEphemeralPath(c.path)));
  const violations: ScopeViolation[] = [];
  const normalizedAllowed = allowedOutputPaths.map(normalizeScopePath).filter(Boolean);

  for (const change of changedFiles) {
    const norm = normalizeScopePath(change.path);

    // 1. Immutable governance & pinned checker paths are NEVER editable by edit workers
    if (isImmutableGovernancePath(norm, opts?.extraProtectedPaths)) {
      violations.push({
        kind: "immutable_governance",
        path: norm,
        detail: `Worker mutated immutable governance or protected path '${norm}'.`,
      });
      continue;
    }

    // 2. Undeclared test deletion guard
    if (change.kind === "deleted" && isTestPath(norm) && !normalizedAllowed.includes(norm)) {
      violations.push({
        kind: "undeclared_test_deletion",
        path: norm,
        detail: `Worker deleted existing test file '${norm}' without explicit declaration in output_paths.`,
      });
      continue;
    }

    // 3. Declared output_paths scope wall. Without declared paths, the wall is the project itself.
    if (normalizedAllowed.length === 0 && norm.startsWith("../")) {
      violations.push({ kind: "out_of_scope", path: norm, detail: `Worker ${change.kind} '${norm}' outside this project.` });
      continue;
    }
    if (normalizedAllowed.length > 0 && !matchesAllowedOutputPath(norm, normalizedAllowed)) {
      violations.push({
        kind: "out_of_scope",
        path: norm,
        detail: `Worker ${change.kind} '${norm}' outside allowed output_paths [${normalizedAllowed.join(", ")}].`,
      });
      continue;
    }

    // 4. Secret leak check on added/modified files before commit/merge
    if (scanSecrets && change.kind !== "deleted" && !norm.startsWith("../")) {
      const fullPath = path.join(workDir, norm);
      if (fs.existsSync(fullPath)) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.isFile() && stat.size <= 1024 * 1024) {
            const content = fs.readFileSync(fullPath, "utf8");
            for (const finding of scanContentForSecrets(norm, content)) {
              violations.push({
                kind: "secret_leak",
                path: norm,
                detail: `Secret detected in '${norm}' [${finding.rule}]: ${finding.message}`,
              });
            }
          }
        } catch {
          // Ignore unreadable transient files
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    changedFiles,
    violations,
  };
}

/**
 * Post-dispatch mutation wall for `readonly` and `verify` workers across ALL CLI drivers.
 * - `readonly`: flags ANY file added/modified/deleted outside ephemeral audit/cache directories
 *   and reverts tracked mutations in git repos when `revertTrackedOnViolation` is true (default).
 * - `verify`: allows ephemeral test/pipeline scratch outside source/spec/governance paths,
 *   but flags mutations to production code, tests, scripts, contracts, specs, or governance files.
 */
export function detectUnauthorizedMutations(
  rootDir: string,
  before: WorkspaceMutationSnapshot,
  accessMode: "readonly" | "verify",
  opts?: { revertTrackedOnViolation?: boolean },
): UnauthorizedMutationResult {
  const revertTracked = opts?.revertTrackedOnViolation ?? true;
  const changedFiles = listChangesSinceSnapshot(rootDir, before).filter((c) => !isEphemeralPath(c.path));
  const violations: ScopeViolation[] = [];
  const revertCandidates: string[] = [];

  for (const change of changedFiles) {
    const norm = normalizeScopePath(change.path);
    if (accessMode === "readonly") {
      violations.push({
        kind: "unauthorized_mutation",
        path: norm,
        detail: `Read-only worker ${change.kind} '${norm}' during read-only audit.`,
      });
      if (change.kind === "modified" || change.kind === "deleted") {
        revertCandidates.push(norm);
      }
    } else if (isVerifyProtectedPath(norm)) {
      violations.push({
        kind: "unauthorized_mutation",
        path: norm,
        detail: `Verification-only worker ${change.kind} protected path '${norm}'.`,
      });
      if (change.kind === "modified" || change.kind === "deleted") {
        revertCandidates.push(norm);
      }
    }
  }

  const revertedPaths: string[] = [];
  if (revertTracked && before.isGitRepo && revertCandidates.length > 0) {
    for (const rel of revertCandidates) {
      if (revertWorkerEdit(rootDir, rel)) revertedPaths.push(rel);
    }
  }

  return {
    ok: violations.length === 0,
    accessMode,
    changedFiles,
    violations,
    revertedPaths,
  };
}

/**
 * Post-dispatch pre-implementation write fence for Stages 0–3 (`discovery`, `requirements`,
 * `specification`, `planning`) across all CLI drivers (IMP-020).
 *
 * Allows edits strictly to planning/spec/doc/contract surfaces (excluding immutable `.sdd/config.yaml`
 * and `.sdd/constitution.md`). Reverts tracked violations via `git checkout --` and moves newly added
 * untracked files into `.sdd/audit/quarantine/` (preserving NO_UNDO recoverability without leaving
 * premature code in the workspace).
 */
export function detectPreImplementationMutations(
  rootDir: string,
  before: WorkspaceMutationSnapshot,
  stage: string,
  opts?: { revertOnViolation?: boolean; quarantineTag?: string },
): PreImplementationMutationResult {
  const revertOnViolation = opts?.revertOnViolation ?? true;
  const changedFiles = listChangesSinceSnapshot(rootDir, before).filter((c) => !isEphemeralPath(c.path));
  const violations: ScopeViolation[] = [];
  const trackedRevertCandidates: string[] = [];
  const addedQuarantineCandidates: string[] = [];

  for (const change of changedFiles) {
    const norm = normalizeScopePath(change.path);
    if (isImmutableGovernancePath(norm)) {
      violations.push({
        kind: "immutable_governance",
        path: norm,
        detail: `Pre-implementation stage '${stage}' ${change.kind} immutable governance file '${norm}'.`,
      });
      if (change.kind === "modified" || change.kind === "deleted") {
        trackedRevertCandidates.push(norm);
      } else {
        addedQuarantineCandidates.push(norm);
      }
      continue;
    }

    if (!isPreImplementationAllowedPath(norm)) {
      violations.push({
        kind: "unauthorized_mutation",
        path: norm,
        detail: `Pre-implementation stage '${stage}' ${change.kind} non-planning path '${norm}' before Gate 3/4 approval.`,
      });
      if (change.kind === "modified" || change.kind === "deleted") {
        trackedRevertCandidates.push(norm);
      } else {
        addedQuarantineCandidates.push(norm);
      }
    }
  }

  const revertedPaths: string[] = [];
  const quarantinedPaths: QuarantinedFileRecord[] = [];

  if (revertOnViolation) {
    if (before.isGitRepo && trackedRevertCandidates.length > 0) {
      for (const rel of trackedRevertCandidates) {
        if (revertWorkerEdit(rootDir, rel)) revertedPaths.push(rel);
      }
    }

    if (addedQuarantineCandidates.length > 0) {
      const safeTag = (opts?.quarantineTag ?? `${stage}-${Date.now()}`).replace(/[^a-zA-Z0-9._-]/g, "-");
      const quarantineRoot = path.join(rootDir, ".sdd/audit/quarantine", safeTag);
      for (const rel of addedQuarantineCandidates) {
        const srcAbs = path.resolve(rootDir, rel);
        if (!srcAbs.startsWith(path.resolve(rootDir) + path.sep) || !fs.existsSync(srcAbs)) continue;
        const dstRel = normalizeScopePath(path.join(".sdd/audit/quarantine", safeTag, rel));
        const dstAbs = path.join(quarantineRoot, rel);
        try {
          fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
          fs.renameSync(srcAbs, dstAbs);
          quarantinedPaths.push({ original: rel, quarantinedTo: dstRel });
        } catch {
          try {
            fs.copyFileSync(srcAbs, dstAbs);
            fs.unlinkSync(srcAbs);
            quarantinedPaths.push({ original: rel, quarantinedTo: dstRel });
          } catch {
            // Preserve original file if quarantine copy fails
          }
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    stage,
    changedFiles,
    violations,
    revertedPaths,
    quarantinedPaths,
  };
}

// ============================================================================
// Small-PR & Per-Task Diff-Size Budget Collector (Lauren Tan / Arena Consensus)
// ============================================================================

export const DEFAULT_PR_SIZE_EXCLUDES: string[] = [
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "uv.lock",
  "poetry.lock",
  "Cargo.lock",
  "go.sum",
  "**/*.lock",
  "**/__snapshots__/**",
  "**/fixtures/**",
  "**/*.generated.*",
  "skills/standalone/**/scripts/*.js",
  ".sdd/audit/**",
  ".sdd/slices/**",
  ".sdd/cache/**",
  ".sdd/worktrees/**",
  ".sdd/prs/**",
];

export interface DiffBudgetFileStat {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}

export interface GitDiffBudgetMeasurement {
  available: boolean;
  unavailableReason?: string;
  changedFilesCount: number;
  changedLinesCount: number;
  excludedFiles: string[];
  files: DiffBudgetFileStat[];
}

export interface PrSizeBudgetEvaluation {
  ok: boolean;
  mode: "off" | "warn" | "error";
  effectiveMaxFiles: number;
  effectiveMaxLines: number;
  tightenedByRisk: boolean;
  errors: string[];
  warnings: string[];
  notes: string[];
}

export function isExcludedFromDiffBudget(relPath: string, patterns: string[] = DEFAULT_PR_SIZE_EXCLUDES): boolean {
  const norm = normalizeScopePath(relPath);
  const base = path.basename(norm);
  for (const raw of patterns) {
    const pat = normalizeScopePath(raw);
    if (!pat) continue;
    if (!pat.includes("/") && !pat.includes("*") && !pat.includes("?")) {
      if (base === pat) return true;
      continue;
    }
    if (pat.includes("*") || pat.includes("?")) {
      if (globToRegExp(pat).test(norm)) return true;
    } else if (norm === pat || norm.startsWith(`${pat}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Measures cumulative Git diff footprint (`git diff --numstat -z -M` + non-ignored untracked files),
 * excluding lockfiles, generated bundles, fixtures, snapshots, and audit directories ONLY from budgeting
 * (never from scope or secret checks). Never fabricates `0` when Git is unavailable.
 */
export function measureGitDiffBudget(
  rootDir: string,
  opts?: {
    baseRef?: string;
    exclude?: string[];
    onlyPaths?: string[];
  },
): GitDiffBudgetMeasurement {
  const isGit = runGit(["rev-parse", "--is-inside-work-tree"], rootDir);
  if (!isGit.ok) {
    return {
      available: false,
      unavailableReason: "Not a git repository; diff-size budget cannot be measured.",
      changedFilesCount: 0,
      changedLinesCount: 0,
      excludedFiles: [],
      files: [],
    };
  }

  const excludePatterns = [...DEFAULT_PR_SIZE_EXCLUDES, ...(opts?.exclude ?? [])];
  const onlySet = opts?.onlyPaths ? new Set(opts.onlyPaths.map(normalizeScopePath).filter(Boolean)) : null;

  const ref = opts?.baseRef && opts.baseRef.trim() ? opts.baseRef.trim() : "HEAD";
  const hasRef = runGit(["rev-parse", "--verify", ref], rootDir).ok;
  const numstatRes = hasRef
    ? runGit(["diff", "--numstat", "-z", "-M", ref], rootDir)
    : runGit(["diff", "--numstat", "-z", "-M", "--cached"], rootDir);
  if (!numstatRes.ok) {
    return {
      available: false,
      unavailableReason: `git diff --numstat failed: ${numstatRes.stderr.trim() || "unknown error"}`,
      changedFilesCount: 0,
      changedLinesCount: 0,
      excludedFiles: [],
      files: [],
    };
  }

  const byPath = new Map<string, DiffBudgetFileStat>();
  const excludedSet = new Set<string>();
  // Not part of the change under review
  const heldBack = new Set([...listHeldUserFiles(rootDir), ...listHeldProjectFiles(rootDir)]);

  const recordFile = (rawPath: string, added: number, deleted: number, binary: boolean) => {
    const norm = normalizeScopePath(rawPath);
    if (!norm || heldBack.has(norm)) return;
    if (onlySet && !onlySet.has(norm)) return;
    if (isExcludedFromDiffBudget(norm, excludePatterns)) {
      excludedSet.add(norm);
      return;
    }
    byPath.set(norm, { path: norm, added, deleted, binary });
  };

  // Parse NUL-delimited `--numstat -z -M`:
  // Standard entry: "<added>\t<deleted>\t<path>\0"
  // Rename entry:   "<added>\t<deleted>\t\0<oldPath>\0<newPath>\0"
  const tokens = numstatRes.stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const firstTab = tok.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = tok.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const addRaw = tok.slice(0, firstTab);
    const delRaw = tok.slice(firstTab + 1, secondTab);
    let filePath = tok.slice(secondTab + 1);
    if (filePath === "" && i + 2 < tokens.length) {
      // Rename: skip oldPath (`tokens[i + 1]`), take newPath (`tokens[i + 2]`)
      filePath = tokens[i + 2];
      i += 2;
    }
    const binary = addRaw === "-" || delRaw === "-";
    const added = binary ? 0 : Math.max(0, Number(addRaw) || 0);
    const deleted = binary ? 0 : Math.max(0, Number(delRaw) || 0);
    recordFile(filePath, added, deleted, binary);
  }

  // Enumerate non-ignored untracked files separately
  const untrackedRes = runGit(["ls-files", "--others", "--exclude-standard", "-z"], rootDir);
  if (untrackedRes.ok && untrackedRes.stdout) {
    for (const rawPath of untrackedRes.stdout.split("\0")) {
      if (!rawPath) continue;
      const norm = normalizeScopePath(rawPath);
      if (!norm || byPath.has(norm)) continue;
      if (onlySet && !onlySet.has(norm)) continue;
      if (isExcludedFromDiffBudget(norm, excludePatterns)) {
        excludedSet.add(norm);
        continue;
      }
      const full = path.join(rootDir, norm);
      if (!fs.existsSync(full)) continue;
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        if (stat.size > 2 * 1024 * 1024) {
          recordFile(norm, 0, 0, true);
          continue;
        }
        const buf = fs.readFileSync(full);
        const isBinary = buf.subarray(0, 4096).includes(0);
        if (isBinary) {
          recordFile(norm, 0, 0, true);
        } else {
          const text = buf.toString("utf8");
          const lineCount = text.length === 0 ? 0 : text.replace(/\r?\n$/, "").split(/\r?\n/).length;
          recordFile(norm, lineCount, 0, false);
        }
      } catch {
        // Ignore transient unreadable untracked file
      }
    }
  }

  const files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const changedLinesCount = files.reduce((sum, f) => sum + f.added + f.deleted, 0);

  return {
    available: true,
    changedFilesCount: files.length,
    changedLinesCount,
    excludedFiles: [...excludedSet].sort(),
    files,
  };
}

/**
 * Evaluates a Git diff measurement against `quality_checks.pr_size` budgets.
 * - Defaults to `mode: "warn"`, `max_changed_files: 20`, `max_changed_lines: 400`, `per_task_max_lines: 150`.
 * - Halves budgets when `halve_on_no_undo !== false` and diff is `NO_UNDO` or trust-demoted.
 * - Honors review-visible per-task `size_exception` waivers.
 */
export function evaluatePrSizeBudget(
  measurement: GitDiffBudgetMeasurement,
  cfg?: PrSizeBudgetConfig,
  opts?: {
    perTask?: boolean;
    taskId?: string;
    undoTier?: "NO_UNDO" | "CLEANUP_UNDO" | "ONE_CLICK_UNDO";
    trustDemoted?: boolean;
    taskWaivers?: Array<{ taskId: string; reason: string }>;
  },
): PrSizeBudgetEvaluation {
  const mode: "off" | "warn" | "error" = cfg?.mode ?? "warn";
  const baseMaxFiles = Math.max(1, cfg?.max_changed_files ?? 20);
  const baseMaxLines = Math.max(10, opts?.perTask ? (cfg?.per_task_max_lines ?? 150) : (cfg?.max_changed_lines ?? 400));
  const halveEnabled = cfg?.halve_on_no_undo !== false;
  const tightenedByRisk = halveEnabled && (opts?.undoTier === "NO_UNDO" || Boolean(opts?.trustDemoted));
  const effectiveMaxFiles = tightenedByRisk ? Math.max(1, Math.floor(baseMaxFiles * 0.5)) : baseMaxFiles;
  const effectiveMaxLines = tightenedByRisk ? Math.max(10, Math.floor(baseMaxLines * 0.5)) : baseMaxLines;

  const errors: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];

  if (mode === "off") {
    return { ok: true, mode, effectiveMaxFiles, effectiveMaxLines, tightenedByRisk, errors, warnings, notes };
  }

  if (!measurement.available) {
    warnings.push(`PR diff-size budget unavailable: ${measurement.unavailableReason ?? "git diff unavailable"}`);
    return { ok: true, mode, effectiveMaxFiles, effectiveMaxLines, tightenedByRisk, errors, warnings, notes };
  }

  const label = opts?.perTask ? `Task ${opts.taskId ?? ""}`.trim() : "PR";
  const riskTag = tightenedByRisk
    ? ` (tightened 0.5x due to ${opts?.undoTier === "NO_UNDO" ? "NO_UNDO diff" : "trust demotion"})`
    : "";
  const activeWaivers = (opts?.taskWaivers ?? []).filter((w) => w.reason.trim().length > 0);
  const hasWaiver = activeWaivers.length > 0;

  if (hasWaiver) {
    notes.push(
      `Diff-size waiver active: ${activeWaivers.map((w) => `${w.taskId}="${w.reason}"`).join("; ")}`,
    );
  }

  const pushFinding = (msg: string) => {
    if (hasWaiver) {
      warnings.push(`${msg} [waived via size_exception: ${activeWaivers.map((w) => w.reason).join("; ")}]`);
    } else if (mode === "error") {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  };

  if (!opts?.perTask && measurement.changedFilesCount > effectiveMaxFiles) {
    pushFinding(
      `${label} diff touches ${measurement.changedFilesCount} non-excluded file(s), exceeding max_changed_files=${effectiveMaxFiles}${riskTag}. Split into smaller vertical slices or declare a review-visible size_exception.`,
    );
  }

  if (measurement.changedLinesCount > effectiveMaxLines) {
    pushFinding(
      `${label} diff changes ${measurement.changedLinesCount} non-excluded line(s), exceeding ${opts?.perTask ? "per_task_max_lines" : "max_changed_lines"}=${effectiveMaxLines}${riskTag}. Shrink the slice, split into follow-up tasks, or declare a review-visible size_exception.`,
    );
  }

  return {
    ok: errors.length === 0,
    mode,
    effectiveMaxFiles,
    effectiveMaxLines,
    tightenedByRisk,
    errors,
    warnings,
    notes,
  };
}

/**
 * Generates a concise prompt instruction injected into implementer WorkerBriefs when PR/task diff budgets are active.
 */
export function buildPrSizePromptNote(cfg?: PrSizeBudgetConfig): string {
  if (!cfg || cfg.mode === "off") return "";
  const taskCap = cfg.per_task_max_lines ?? 150;
  const prCap = cfg.max_changed_lines ?? 400;
  return ` Keep changes small and reviewable (target <= ${taskCap} changed lines per task, <= ${prCap} per PR; exclude generated files).`;
}
