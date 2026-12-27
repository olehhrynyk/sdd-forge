import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type SubtractiveChangeKind = "simplify" | "replace" | "deprecate";
export type EvolutionChangeKind = "add" | SubtractiveChangeKind;
export type VerificationProfileId = "full" | "evolve" | "evals" | "compiler";

export interface BuiltinVerificationProfile {
  id: VerificationProfileId;
  description: string;
  command: string[];
}

export const BUILTIN_VERIFICATION_PROFILES: Record<VerificationProfileId, BuiltinVerificationProfile> = {
  full: {
    id: "full",
    description: "Full framework check: upstream check, schema/skill validator, compile check, unit tests, and all 5 eval tiers",
    command: ["bun", "run", "check:all"],
  },
  evolve: {
    id: "evolve",
    description: "Evolution Arena and critique unit tests",
    command: ["bun", "test", "tests/evolve-arena.test.ts", "tests/evolve-critique.test.ts"],
  },
  evals: {
    id: "evals",
    description: "All 5 offline SDD evaluation tiers",
    command: ["bun", "run", "evals"],
  },
  compiler: {
    id: "compiler",
    description: "Schema/skill validator + drift-free compiler check",
    command: ["bun", "run", "validate"],
  },
};

export interface ProtectedInvariantRule {
  category:
    | "secret_scanning"
    | "pii_and_inputs_hygiene"
    | "scope_wall"
    | "test_integrity"
    | "trust_and_no_undo"
    | "constitution_and_evals";
  description: string;
  match: (normPath: string) => boolean;
}

export const PROTECTED_INVARIANT_RULES: ProtectedInvariantRule[] = [
  {
    category: "secret_scanning",
    description: "Secret scanning & pre-commit redaction guardrails",
    match: (p) => p === "src/secret-scanner.ts",
  },
  {
    category: "pii_and_inputs_hygiene",
    description: "Inputs provenance, PII blocking, and zero-PII enforcement",
    match: (p) => p === "src/inputs-hygiene.ts" || p === "src/inputs-manifest.ts",
  },
  {
    category: "scope_wall",
    description: "Cross-driver diff-scope, wave collision, and readonly/verify mutation guard",
    match: (p) => p === "src/factory/scope-guard.ts",
  },
  {
    category: "test_integrity",
    description: "Tautological/empty/skipped test integrity guard",
    match: (p) => p === "src/test-integrity-check.ts",
  },
  {
    category: "trust_and_no_undo",
    description: "Closed-loop trust demotion, NO_UNDO merge guard, and verification attestations",
    match: (p) =>
      p === "src/factory/trust-ledger.ts" ||
      p === "src/factory/vcs/index.ts" ||
      p === "src/factory/reliability.ts",
  },
  {
    category: "constitution_and_evals",
    description: "Immutable governance constitution, offline eval suite, and anti-guardrail-weakening check",
    match: (p) => p.endsWith(".sdd/constitution.md") || p.startsWith("evals/"),
  },
];

export interface CritiqueFileEntry {
  path: string;
  category: "core_skill" | "pack_skill" | "upstream_skill" | "src_module" | "runtime_adapter" | "cost_model";
  lines: number;
  bytes: number;
  sha256Short: string;
  upstreamSource?: string;
  upstreamCommit?: string;
  relatedTests: string[];
}

export interface CritiqueDossier {
  frameworkRoot: string;
  totalFiles: number;
  totalSkillLines: number;
  totalSrcLines: number;
  entries: CritiqueFileEntry[];
  upstreamLockCount: number;
  evalCaseCount: number;
}

export interface ProtectedTouchReport {
  touchesProtected: boolean;
  matchedCategories: string[];
  matchedPaths: string[];
}

export interface SubtractiveContractCheck {
  ok: boolean;
  reasons: string[];
  protectedTouch: ProtectedTouchReport;
}

export function normalizeRelPath(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
}

/** Everything a pitch says it touches. Neither list may hide what is only in the other one. */
export function pitchPathUnion(pitch: { target_paths?: unknown; files_to_touch?: unknown }): string[] {
  const listed = [pitch.target_paths, pitch.files_to_touch].flatMap((list): unknown[] => (Array.isArray(list) ? list : []));
  return [...new Set(listed.filter((p) => typeof p === "string").map(normalizeRelPath).filter(Boolean))];
}

export function isSubtractiveChangeKind(kind: string | undefined): kind is SubtractiveChangeKind {
  return kind === "simplify" || kind === "replace" || kind === "deprecate";
}

export function resolveVerificationProfileCommand(profileId?: string): string[] | null {
  if (!profileId) return null;
  const key = profileId.trim().toLowerCase() as VerificationProfileId;
  return BUILTIN_VERIFICATION_PROFILES[key]?.command ?? null;
}

/**
 * Checks whether any candidate target path intersects SDD Forge's protected safety invariants
 * (secret scanning, PII hygiene, scope walls, test integrity, trust/NO_UNDO controls, constitution/evals).
 */
export function checkProtectedInvariantTouch(paths: string[]): ProtectedTouchReport {
  const categories = new Set<string>();
  const matchedPaths = new Set<string>();

  for (const raw of paths) {
    const norm = normalizeRelPath(raw);
    if (!norm) continue;
    for (const rule of PROTECTED_INVARIANT_RULES) {
      if (rule.match(norm)) {
        categories.add(rule.category);
        matchedPaths.add(norm);
      }
    }
  }

  return {
    touchesProtected: matchedPaths.size > 0,
    matchedCategories: [...categories].sort(),
    matchedPaths: [...matchedPaths].sort(),
  };
}

/**
 * Counts deterministic eval cases across `evals/cases/*.yaml|*.yml|*.json` and inline assertion calls
 * in `evals/run-evals.ts` so subtractive self-edits can never silently shrink eval coverage.
 */
export function countEvalCases(rootDir: string): number {
  let count = 0;
  const casesDir = path.join(rootDir, "evals/cases");
  if (fs.existsSync(casesDir)) {
    for (const name of fs.readdirSync(casesDir).sort()) {
      const fullPath = path.join(casesDir, name);
      if (name.endsWith(".yaml") || name.endsWith(".yml")) {
        try {
          const raw = fs.readFileSync(fullPath, "utf8");
          const matches = raw.match(/^\s*-\s+id\s*:/gm);
          if (matches) count += matches.length;
        } catch {
          // Skip unreadable
        }
      } else if (name.endsWith(".json")) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8")) as unknown;
          if (Array.isArray(parsed)) {
            count += parsed.length;
          } else if (parsed && typeof parsed === "object") {
            for (const val of Object.values(parsed as Record<string, unknown>)) {
              if (Array.isArray(val)) count += val.length;
            }
          }
        } catch {
          // Skip unreadable or malformed JSON
        }
      }
    }
  }
  const runnerPath = path.join(rootDir, "evals/run-evals.ts");
  if (fs.existsSync(runnerPath)) {
    try {
      const raw = fs.readFileSync(runnerPath, "utf8");
      const matches = raw.match(/\b(?:record|check|runCase|pass|assertEval)\s*\(/g);
      if (matches) count += matches.length;
    } catch {
      // Skip unreadable
    }
  }
  return count;
}

function walkFilesSorted(dir: string, maxDepth = 4): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (cur: string, depth: number) => {
    if (depth > maxDepth) return;
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir, 0);
  return out;
}

interface UpstreamLockEntry {
  source?: string;
  commit?: string;
  files?: Array<{ local_path?: string; dest?: string; sha256?: string }>;
}

function loadUpstreamProvenanceMap(frameworkRoot: string): {
  byPath: Map<string, { source: string; commit: string }>;
  lockCount: number;
} {
  const byPath = new Map<string, { source: string; commit: string }>();
  const lockPath = path.join(frameworkRoot, "skills/upstream/.upstream-lock.json");
  if (!fs.existsSync(lockPath)) return { byPath, lockCount: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
      sources?: Record<string, UpstreamLockEntry>;
      files?: Record<string, { source?: string; commit?: string }>;
    };
    let count = 0;
    if (parsed.sources) {
      for (const [srcId, entry] of Object.entries(parsed.sources)) {
        const commit = String(entry.commit ?? "unknown").slice(0, 12);
        for (const f of entry.files ?? []) {
          const p = normalizeRelPath(f.local_path ?? f.dest ?? "");
          if (p) {
            byPath.set(p, { source: entry.source ?? srcId, commit });
            count++;
          }
        }
      }
    }
    if (parsed.files) {
      for (const [rel, meta] of Object.entries(parsed.files)) {
        const p = normalizeRelPath(rel);
        if (p && !byPath.has(p)) {
          byPath.set(p, {
            source: String(meta.source ?? "upstream"),
            commit: String(meta.commit ?? "unknown").slice(0, 12),
          });
          count++;
        }
      }
    }
    return { byPath, lockCount: count };
  } catch {
    return { byPath, lockCount: 0 };
  }
}

/**
 * Builds a deterministic, read-only critique dossier of framework source modules,
 * core/pack/upstream skills, runtime adapters, and cost-model files (with content hashes,
 * line counts, upstream lock provenance, and covering tests). Never scores staleness by file age.
 */
export function buildCritiqueDossier(frameworkRoot: string): CritiqueDossier {
  const fwRoot = path.resolve(frameworkRoot);
  const { byPath: upstreamProv, lockCount } = loadUpstreamProvenanceMap(fwRoot);
  const testFiles = walkFilesSorted(path.join(fwRoot, "tests"), 2).map((f) =>
    normalizeRelPath(path.relative(fwRoot, f)),
  );

  const entries: CritiqueFileEntry[] = [];
  const addFile = (fullPath: string, category: CritiqueFileEntry["category"]) => {
    if (!fs.existsSync(fullPath)) return;
    const rel = normalizeRelPath(path.relative(fwRoot, fullPath));
    const buf = fs.readFileSync(fullPath);
    const text = buf.toString("utf8");
    const lines = text.length === 0 ? 0 : text.split(/\r?\n/).length;
    const sha256Short = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
    const stem = path.basename(rel, path.extname(rel)).toLowerCase();
    const relatedTests = testFiles
      .filter((t) => stem.length >= 3 && t.toLowerCase().includes(stem))
      .slice(0, 3);
    const prov = upstreamProv.get(rel);
    entries.push({
      path: rel,
      category,
      lines,
      bytes: buf.byteLength,
      sha256Short,
      upstreamSource: prov?.source,
      upstreamCommit: prov?.commit,
      relatedTests,
    });
  };

  for (const f of walkFilesSorted(path.join(fwRoot, "skills/core"), 3)) {
    if (f.endsWith(".md")) addFile(f, "core_skill");
  }
  for (const f of walkFilesSorted(path.join(fwRoot, "skills/packs"), 3)) {
    if (f.endsWith(".md")) addFile(f, "pack_skill");
  }
  for (const f of walkFilesSorted(path.join(fwRoot, "skills/upstream"), 3)) {
    if (f.endsWith(".md")) addFile(f, "upstream_skill");
  }
  for (const f of walkFilesSorted(path.join(fwRoot, "adapters/runtimes"), 2)) {
    if (f.endsWith(".yaml") || f.endsWith(".yml")) addFile(f, "runtime_adapter");
  }
  for (const f of walkFilesSorted(path.join(fwRoot, "src"), 3)) {
    if (!f.endsWith(".ts")) continue;
    const rel = normalizeRelPath(path.relative(fwRoot, f));
    addFile(f, rel === "src/cost-tracker.ts" ? "cost_model" : "src_module");
  }

  entries.sort((a, b) => a.path.localeCompare(b.path));
  const totalSkillLines = entries
    .filter((e) => e.category.endsWith("_skill"))
    .reduce((acc, e) => acc + e.lines, 0);
  const totalSrcLines = entries
    .filter((e) => e.category === "src_module" || e.category === "cost_model")
    .reduce((acc, e) => acc + e.lines, 0);

  return {
    frameworkRoot: fwRoot,
    totalFiles: entries.length,
    totalSkillLines,
    totalSrcLines,
    entries,
    upstreamLockCount: lockCount,
    evalCaseCount: countEvalCases(fwRoot),
  };
}

export function formatCritiqueDossierMarkdown(dossier: CritiqueDossier): string {
  const topSkills = [...dossier.entries]
    .filter((e) => e.category.endsWith("_skill"))
    .sort((a, b) => b.lines - a.lines)
    .slice(0, 18);
  const topModules = [...dossier.entries]
    .filter((e) => e.category === "src_module" || e.category === "cost_model")
    .sort((a, b) => b.lines - a.lines)
    .slice(0, 15);
  const runtimes = dossier.entries.filter((e) => e.category === "runtime_adapter");

  return [
    `## Deterministic Subtractive Critique Dossier (Read-Only, $0.00)`,
    `- Framework files scanned: ${dossier.totalFiles} | Skill lines: ${dossier.totalSkillLines} | Core src lines: ${dossier.totalSrcLines} | Eval cases: ${dossier.evalCaseCount} | Upstream locked files: ${dossier.upstreamLockCount}`,
    `- Policy: File age alone NEVER qualifies something as stale. Every simplify/replace/deprecate pitch MUST cite concrete code/skill evidence and a clear preserved-invariant + rollback plan.`,
    ``,
    `### Largest Skills (core / pack / upstream)`,
    ...topSkills.map(
      (e) =>
        `- \`${e.path}\` (${e.lines} lines, sha=${e.sha256Short}${e.upstreamSource ? `, upstream=${e.upstreamSource}@${e.upstreamCommit}` : ""})`,
    ),
    ``,
    `### Largest Framework Modules & Cost Model`,
    ...topModules.map(
      (e) =>
        `- \`${e.path}\` (${e.lines} lines, sha=${e.sha256Short}${e.relatedTests.length ? `, tests=[${e.relatedTests.join(", ")}]` : ""})`,
    ),
    ``,
    `### Runtime Adapters`,
    ...runtimes.map((e) => `- \`${e.path}\` (${e.lines} lines, sha=${e.sha256Short})`),
    ``,
    `### Protected Safety Invariant Categories (refused for automatic \`scout --apply\`)`,
    ...PROTECTED_INVARIANT_RULES.map((r) => `- \`${r.category}\`: ${r.description}`),
    ``,
    `### Fixed Built-In Verification Profiles (choose ONE; arbitrary shell commands rejected)`,
    ...Object.values(BUILTIN_VERIFICATION_PROFILES).map(
      (p) => `- \`${p.id}\`: \`${p.command.join(" ")}\` — ${p.description}`,
    ),
  ].join("\n");
}

const AGE_ONLY_RATIONALE_RE =
  /\b(?:months?\s+old|years?\s+old|old\s+file|hasn't\s+been\s+touched|not\s+modified\s+since|stale\s+by\s+age|dated\s+from\s+\d{4})\b/i;

const CONCRETE_CODE_EVIDENCE_RE =
  /(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+|:[0-9]+\b|\b(?:function|export|flag|--[a-z0-9-]+|SKILL\.md|yaml|hook|driver|gatekeeper|redundant|duplicate|superseded\s+by)\b)/i;

/**
 * Deterministic mechanical contract validator for `--critique` subtractive Arena pitches.
 * Enforces structural completeness, valid fixed verification profile, concrete target paths,
 * and rejects age-only rationales without concrete code/capability evidence.
 */
export function evaluateSubtractivePitchContract(pitch: {
  change_kind?: string;
  target_paths?: string[];
  files_to_touch?: string[];
  preserved_invariants?: string[];
  rollback_path?: string;
  verification_profile?: string;
  evidence?: string;
  problem?: string;
}): SubtractiveContractCheck {
  const reasons: string[] = [];
  const targetPaths = pitchPathUnion(pitch);
  const protectedTouch = checkProtectedInvariantTouch(targetPaths);

  if (!isSubtractiveChangeKind(pitch.change_kind)) {
    reasons.push(
      `Subtractive critique mode requires change_kind in ["simplify", "replace", "deprecate"] (got '${pitch.change_kind ?? "missing"}')`,
    );
  }
  if (targetPaths.length === 0) {
    reasons.push("Subtractive pitch missing concrete target_paths[]");
  }
  if (!Array.isArray(pitch.preserved_invariants) || pitch.preserved_invariants.filter((s) => s.trim().length > 0).length === 0) {
    reasons.push("Subtractive pitch missing preserved_invariants[]");
  }
  if (!pitch.rollback_path || pitch.rollback_path.trim().length < 10) {
    reasons.push("Subtractive pitch missing concrete rollback_path (min 10 chars)");
  }
  if (!resolveVerificationProfileCommand(pitch.verification_profile)) {
    reasons.push(
      `Invalid or missing verification_profile '${pitch.verification_profile ?? ""}' (expected one of: ${Object.keys(BUILTIN_VERIFICATION_PROFILES).join(", ")})`,
    );
  }

  const evidenceText = `${pitch.evidence ?? ""} ${pitch.problem ?? ""}`.trim();
  if (AGE_ONLY_RATIONALE_RE.test(evidenceText) && !CONCRETE_CODE_EVIDENCE_RE.test(evidenceText)) {
    reasons.push("Age-only staleness claim rejected: cite concrete file/symbol/flag/capability evidence rather than file age");
  }

  return {
    ok: reasons.length === 0,
    reasons,
    protectedTouch,
  };
}
