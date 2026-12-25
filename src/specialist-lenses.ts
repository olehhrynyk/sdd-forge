import fs from "node:fs";
import path from "node:path";
import { FRAMEWORK_ROOT, toProjectResources } from "./framework.ts";
import type { LoadedProject, ReviewLensConfig } from "./types.ts";

export interface ResolvedSpecialistLens {
  id: string;
  label: string;
  source: "builtin" | "pack" | "config";
  /** Empty for a lens that is only there because it was asked for by its id. */
  matchedFiles: string[];
  invariants: string[];
  checklists: string[];
}

export interface SpecialistLensResolution {
  lenses: ResolvedSpecialistLens[];
  packChecklists: string[];
  /** Deduplicated checklist pointers (relative to project root or framework root) that exist on disk */
  checklistPointers: string[];
  /** Formatted Markdown section for Spec Slicer (empty string when no lenses matched) */
  specSliceSection: string;
  /** Concise audit rubric block for Stage 5 / Wave Review objectives (empty string when no lenses matched) */
  reviewObjectiveAddendum: string;
}

export const BUILTIN_SPECIALIST_LENSES: ReviewLensConfig[] = [
  {
    id: "devops-infra",
    label: "DevOps & Infrastructure",
    match_paths: [
      "Dockerfile",
      "Dockerfile.*",
      "**/Dockerfile",
      "**/Dockerfile.*",
      "docker-compose*.yml",
      "docker-compose*.yaml",
      "**/docker-compose*.yml",
      "**/docker-compose*.yaml",
      ".github/workflows/**",
      ".gitlab-ci.yml",
      "infra/**",
      "terraform/**",
      "**/*.tf",
      "k8s/**",
      "helm/**",
    ],
    invariants: [
      "Pin container base images and third-party CI actions; avoid unpinned `:latest` or privileged root containers.",
      "Scope CI workflow `permissions:` and IAM/network ingress rules to explicit least-privilege boundaries.",
      "Keep all secrets out of Dockerfiles, Compose files, CI YAML, and IaC state; verify dry-run / rollback safety.",
    ],
    checklists: ["skills/packs/devops-platform/checklists/devops-platform-gates.md"],
  },
  {
    id: "security-auth",
    label: "Security & Auth Boundaries",
    match_paths: [
      "**/auth/**",
      "**/*auth*.*",
      "**/rbac/**",
      "**/oauth/**",
      "**/jwt/**",
      "**/crypto/**",
      "**/middleware/**",
      "**/security/**",
    ],
    invariants: [
      "Enforce authentication & authorization server-side at the seam boundary; never trust client-supplied identity/role claims.",
      "Validate and sanitize untrusted inputs at boundaries; never log tokens, credentials, session IDs, or raw PII.",
      "Verify negative-path tests cover unauthorized (401/403) and malformed-token rejection.",
    ],
    checklists: ["skills/upstream/addyosmani/references/security-checklist.md"],
  },
  {
    id: "data-migration",
    label: "Data Contracts & Migrations",
    match_paths: [
      "migrations/**",
      "**/migrations/**",
      "**/*.sql",
      "odps.yaml",
      "contracts/**",
      "**/contracts/**",
      "**/*.odcs.yaml",
    ],
    invariants: [
      "Guarantee idempotent re-runs (`MERGE` / delete-and-insert per partition / `IF NOT EXISTS`) with zero duplicate primary keys.",
      "Enforce zero raw PII (email, phone, SSN) in serving/non-restricted outputs; verify explicit masking/hashing contracts.",
      "Keep ODPS / ODCS contracts synchronized with live DDL/SQLite schemas and rollback/backfill expectations.",
    ],
  },
  {
    id: "qa-test-rigor",
    label: "QA & Test Integrity",
    match_paths: [
      "tests/**",
      "**/tests/**",
      "__tests__/**",
      "**/__tests__/**",
      "**/*.test.*",
      "**/*.spec.*",
      "**/test_*.py",
      "**/*_test.py",
    ],
    invariants: [
      "Test public module seams and edge/error cases without tautological assertions (`expect(true).toBe(true)`) or focused `.only` directives.",
      "Keep tests deterministic (no unseeded wall-clock flakiness or live external network dependence) and document any waived skips.",
    ],
  },
];

function globToRegExp(glob: string): RegExp {
  const norm = glob.replaceAll("\\", "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

export function matchesLensGlob(filePath: string, glob: string): boolean {
  const normFile = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return globToRegExp(glob).test(normFile);
}

const isAbsolutePath = (file: string): boolean => path.posix.isAbsolute(file) || path.win32.isAbsolute(file);

/** The folder without its symlinks, or null when there is none. */
function realPathOf(file: string): string | null {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

/**
 * Where a reviewer finds a checklist, from the project's folder, or null. A project names checklists in its own files, so
 * the path must not lead out of what the reviewer may read: neither by itself, nor through a symlink.
 */
function resolveExistingChecklistPointer(project: LoadedProject, candidatePath: string): string | null {
  const { rootDir, usesInstalledFramework } = project;
  // With an installed framework only what was copied into the project: a reviewer cannot read files outside the repository
  const asked = usesInstalledFramework ? toProjectResources(candidatePath) : candidatePath;
  const local = path.posix.normalize(asked.replaceAll("\\", "/"));
  if (isAbsolutePath(asked) || local === ".." || local.startsWith("../")) return null;

  const roots = usesInstalledFramework ? [rootDir] : [rootDir, FRAMEWORK_ROOT]; // The second for data products in the framework's repository
  const permitted = roots.map(realPathOf).filter((root) => root !== null);
  for (const root of roots) {
    const file = path.resolve(root, local);
    const target = realPathOf(file);
    if (target && permitted.some((real) => target === real || target.startsWith(real + path.sep))) return path.relative(rootDir, file).replaceAll(path.sep, "/");
  }
  return null;
}

/** Every lens a project has. One in `.sdd/config.yaml` replaces that of a pack with the same id, and both replace a built-in one. */
export function listAvailableSpecialistLenses(project: LoadedProject): Array<ReviewLensConfig & { source: "builtin" | "pack" | "config" }> {
  const byId = new Map<string, ReviewLensConfig & { source: "builtin" | "pack" | "config" }>();
  for (const def of BUILTIN_SPECIALIST_LENSES) byId.set(def.id, { ...def, source: "builtin" });
  for (const pack of project.activePacks) {
    for (const def of pack.stage_hooks?.validation?.review_lenses ?? []) byId.set(def.id, { ...def, source: "pack" });
  }
  for (const def of project.config.review_lenses ?? []) byId.set(def.id, { ...def, source: "config" });
  return [...byId.values()];
}

/**
 * Deterministically resolves active path-triggered specialist lenses AND active Domain Pack validation
 * checklists from a list of task output paths or wave/diff changed files (IMP-004). Lenses named in
 * `explicitLensIds` are attached whether or not a path matches; ids that no lens has are ignored here,
 * because `validateExecutionPlan` refuses them.
 */
export function resolveSpecialistLenses(
  targetPaths: string[],
  project: LoadedProject,
  explicitLensIds: string[] = [],
): SpecialistLensResolution {
  const normPaths = [...new Set(targetPaths.map((p) => p.replaceAll("\\", "/").replace(/^\.\//, "")).filter(Boolean))].sort();
  const explicit = new Set(explicitLensIds);

  const matchedLenses: ResolvedSpecialistLens[] = [];
  const pointerSet = new Set<string>();

  for (const { source, ...def } of listAvailableSpecialistLenses(project)) {
    const matchedFiles = normPaths.filter((fp) => def.match_paths.some((g) => matchesLensGlob(fp, g)));
    if (matchedFiles.length === 0 && !explicit.has(def.id)) continue;

    const resolvedChecklists: string[] = [];
    for (const c of def.checklists ?? []) {
      const ptr = resolveExistingChecklistPointer(project, c);
      if (ptr) {
        resolvedChecklists.push(ptr);
        pointerSet.add(ptr);
      }
    }

    matchedLenses.push({
      id: def.id,
      label: def.label,
      source,
      matchedFiles,
      invariants: def.invariants,
      checklists: resolvedChecklists,
    });
  }

  // Always include active Domain Pack validation checklists (closing the gap where reviewer_standards never saw them)
  const packChecklists: string[] = [];
  for (const pack of project.activePacks) {
    for (const chk of pack.stage_hooks?.validation?.checklists ?? []) {
      const ptr = resolveExistingChecklistPointer(project, chk);
      if (ptr && !packChecklists.includes(ptr)) {
        packChecklists.push(ptr);
        pointerSet.add(ptr);
      }
    }
  }

  let specSliceSection = "";
  if (matchedLenses.length > 0) {
    const how = [
      ...(matchedLenses.some((l) => l.matchedFiles.length > 0) ? ["Path-Triggered"] : []),
      ...(matchedLenses.some((l) => l.matchedFiles.length === 0) ? ["Explicitly Attached"] : []),
    ].join(" & ");
    const lines: string[] = [`## Matched Specialist Lenses (${how})`, ""];
    for (const lens of matchedLenses) {
      const why = lens.matchedFiles.length > 0 ? `matched: ${lens.matchedFiles.slice(0, 4).map((f) => `\`${f}\``).join(", ")}` : "explicitly attached";
      lines.push(`### ${lens.label} (\`${lens.id}\` — ${why})`);
      for (const inv of lens.invariants) {
        lines.push(`- ${inv}`);
      }
      lines.push("");
    }
    specSliceSection = lines.join("\n").trimEnd();
  }

  let reviewObjectiveAddendum = "";
  if (matchedLenses.length > 0 || packChecklists.length > 0) {
    const parts: string[] = [];
    if (matchedLenses.length > 0) {
      parts.push(
        `Matched Specialist Lenses: ${matchedLenses.map((l) => `${l.id} (${l.matchedFiles.slice(0, 3).join(", ") || "explicitly attached"})`).join("; ")}.`,
      );
      const flatInvariants = matchedLenses.flatMap((l) => l.invariants.map((inv) => `[${l.id}] ${inv}`));
      parts.push(`Verify these specialist invariants: ${flatInvariants.join(" | ")}.`);
    }
    if (packChecklists.length > 0) {
      parts.push(`Audit against active Domain Pack checklists: ${packChecklists.join(", ")}.`);
    }
    reviewObjectiveAddendum = ` ${parts.join(" ")}`;
  }

  return {
    lenses: matchedLenses,
    packChecklists,
    checklistPointers: [...pointerSet],
    specSliceSection,
    reviewObjectiveAddendum,
  };
}
