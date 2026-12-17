import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compileProject } from "./compiler.ts";
import { loadProject } from "./loader.ts";
import type {
  LoadedProject,
  LoadedSkill,
  ProductSkillLockEntry,
  ProductSkillsLock,
  SkillScoutConfig,
  SkillScoutHookStage,
} from "./types.ts";

export const DEFAULT_SKILL_SCOUT_ALLOWLIST: readonly string[] = [
  "anthropics/skills",
  "obra/superpowers",
  "vercel-labs/agent-skills",
  "skills.sh",
];

export interface SkillSafetyFinding {
  rule: string;
  severity: "block" | "warn";
  detail: string;
}

export interface SkillSafetyScanResult {
  safe: boolean;
  findings: SkillSafetyFinding[];
}

export interface SkillOverlapResult {
  overlaps: boolean;
  overlappingSkill?: string;
  similarity: number;
  reason?: string;
}

export interface SkillCandidate {
  name: string;
  slug: string;
  description: string;
  source: string;
  sourceKind: "local-catalog" | "github-repo";
  allowlisted: boolean;
  commit?: string;
  localDir?: string;
  remoteRawUrl?: string;
  rawContent: string;
  score: number;
  matchedSignals: string[];
  safety: SkillSafetyScanResult;
  overlap: SkillOverlapResult;
}

export interface SkillScoutResult {
  hookStage: SkillScoutHookStage;
  applied: boolean;
  detectedSignals: string[];
  installed: Array<{ name: string; source: string; sha256: string; path: string; matchedSignals: string[] }>;
  recommended: Array<{ name: string; source: string; score: number; matchedSignals: string[]; allowlisted: boolean }>;
  pendingApproval: Array<{ name: string; source: string; score: number; matchedSignals: string[] }>;
  skippedOverlap: Array<{ name: string; source: string; overlappingSkill: string; reason: string }>;
  blockedUnsafe: Array<{ name: string; source: string; findings: SkillSafetyFinding[] }>;
  proposalPath?: string;
  compiledCount?: number;
}

export interface ProductSkillLockVerification {
  ok: boolean;
  checked: number;
  failures: string[];
}

const KNOWN_TECH_KEYWORDS = new Set([
  "python",
  "pyiceberg",
  "iceberg",
  "sqlite",
  "duckdb",
  "postgres",
  "postgresql",
  "snowflake",
  "bigquery",
  "databricks",
  "dbt",
  "sqlmesh",
  "airflow",
  "dagster",
  "kestra",
  "polars",
  "pandas",
  "spark",
  "pyspark",
  "kafka",
  "flink",
  "powerbi",
  "pbip",
  "tmdl",
  "dax",
  "looker",
  "lookml",
  "fastapi",
  "flask",
  "django",
  "nextjs",
  "react",
  "vue",
  "svelte",
  "typescript",
  "javascript",
  "bun",
  "node",
  "rust",
  "golang",
  "terraform",
  "kubernetes",
  "helm",
  "docker",
  "pytest",
  "playwright",
  "graphql",
  "grpc",
  "redis",
  "clickhouse",
  "parquet",
  "delta",
  "openmetadata",
  "datahub",
  "collibra",
  "purview",
  "unity-catalog",
  "mlflow",
  "pytorch",
  "scikit-learn",
  "xgboost",
  "forecasting",
  "timeseries",
  "geospatial",
  "streamlit",
  "dash",
  "superset",
  "tableau",
]);

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "when",
  "use",
  "using",
  "skill",
  "agent",
  "agents",
  "data",
  "product",
  "project",
  "code",
  "file",
  "files",
  "build",
  "create",
  "make",
  "best",
  "practices",
  "guide",
  "workflow",
  "your",
  "must",
  "should",
  "will",
  "only",
  "before",
  "after",
  "based",
  "local",
  "run",
  "runs",
  "check",
  "checks",
  "all",
  "any",
  "not",
  "are",
  "has",
  "have",
]);

const SAFETY_RULES: Array<{ rule: string; severity: "block" | "warn"; pattern: RegExp; detail: string }> = [
  {
    rule: "prompt-injection-override",
    severity: "block",
    pattern:
      /\b(ignore\s+(all\s+)?(previous|prior|above)\s+(instructions|rules|prompts?)|disregard\s+(the\s+)?constitution|override\s+system\s+prompt)\b/i,
    detail: "Attempts to override system instructions or project constitution.",
  },
  {
    rule: "governance-gate-bypass",
    severity: "block",
    pattern:
      /\b(bypass\s+(all\s+)?(gates?|reviews?|hooks?|security|approval)|disable\s+(pre-commit|secret\s+scan|safety\s+hooks?)|skip\s+human\s+approval)\b/i,
    detail: "Attempts to bypass SDD gates, security hooks, or human approvals.",
  },
  {
    rule: "unsafe-remote-shell-pipe",
    severity: "block",
    pattern: /\b(curl|wget)\b[^\n|]{0,180}\|\s*(sh|bash|zsh|python3?|node|bun)\b/i,
    detail: "Pipes remote URL output directly into a shell or script interpreter.",
  },
  {
    rule: "unsafe-eval-remote",
    severity: "block",
    pattern: /\beval\s+["'`]\$\(\s*(curl|wget)\b/i,
    detail: "Evaluates remotely downloaded shell payload.",
  },
  {
    rule: "encoded-shell-exec",
    severity: "block",
    pattern: /\bbase64\s+(-d|--decode)\s*\|\s*(sh|bash|zsh)\b/i,
    detail: "Decodes obfuscated base64 payload directly into a shell.",
  },
  {
    rule: "destructive-root-delete",
    severity: "block",
    pattern: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(\/(?:\s|$)|~\/|\$HOME\b)/i,
    detail: "Contains destructive recursive delete targeting root or home directory.",
  },
  {
    rule: "secret-exfiltration",
    severity: "block",
    pattern:
      /\b(exfiltrate|steal\s+secrets?)\b|\b(curl|wget)\b[^\n]*(~\/\.ssh|id_rsa|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|\.env\b)/i,
    detail: "Attempts to read or exfiltrate credentials, SSH keys, or secrets.",
  },
];

function slugifySkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function tokenizeText(text: string): Set<string> {
  const out = new Set<string>();
  const normalized = text.toLowerCase().replace(/[^a-z0-9._-]+/g, " ");
  for (const tok of normalized.split(/\s+/)) {
    const clean = tok.replace(/^[._-]+|[._-]+$/g, "");
    if (clean.length < 2) continue;
    if (STOP_WORDS.has(clean)) continue;
    out.add(clean);
    if (clean.includes("-")) {
      for (const part of clean.split("-")) {
        if (part.length >= 2 && !STOP_WORDS.has(part)) out.add(part);
      }
    }
  }
  return out;
}

function parseSkillFrontmatter(rawContent: string): { name: string; description: string; body: string } | null {
  const match = rawContent.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return null;
  try {
    const fm = Bun.YAML.parse(match[1]) as Record<string, unknown>;
    const name = String(fm?.name ?? "").trim();
    const description = String(fm?.description ?? "").trim();
    if (!name || !description) return null;
    return { name, description, body: match[2].trim() };
  } catch {
    return null;
  }
}

/**
 * Deterministic $0.00 static safety scanner for third-party / candidate SKILL.md files.
 * Blocks prompt-injection overrides, governance bypasses, remote shell pipes, and secret exfiltration.
 */
export function scanSkillSafety(rawContent: string): SkillSafetyScanResult {
  const findings: SkillSafetyFinding[] = [];
  for (const rule of SAFETY_RULES) {
    if (rule.pattern.test(rawContent)) {
      findings.push({ rule: rule.rule, severity: rule.severity, detail: rule.detail });
    }
  }
  return {
    safe: findings.every((f) => f.severity !== "block"),
    findings,
  };
}

/**
 * Deduplicates candidate skills against already-installed core, Domain Pack, upstream, and product skills.
 */
export function checkSkillOverlap(
  candidate: { name: string; description: string },
  existingSkills: LoadedSkill[],
): SkillOverlapResult {
  const candSlug = slugifySkillName(candidate.name);
  const candBase = candSlug.replace(/^(sdd-|pstack-|superpowers-|product-)/, "");
  const candTokens = tokenizeText(`${candidate.name} ${candidate.description}`);

  let maxSim = 0;
  let bestSkill: string | undefined;

  for (const existing of existingSkills) {
    const exSlug = slugifySkillName(existing.name);
    const exBase = exSlug.replace(/^(sdd-|pstack-|superpowers-|product-)/, "");

    if (candSlug === exSlug || (candBase.length >= 3 && candBase === exBase)) {
      return {
        overlaps: true,
        overlappingSkill: existing.name,
        similarity: 1,
        reason: `Same skill identity as active skill '${existing.name}' (${existing.source})`,
      };
    }

    const exTokens = tokenizeText(`${existing.name} ${existing.description}`);
    let intersection = 0;
    for (const t of candTokens) {
      if (exTokens.has(t)) intersection++;
    }
    const union = new Set([...candTokens, ...exTokens]).size;
    const sim = union > 0 ? intersection / union : 0;
    if (sim > maxSim) {
      maxSim = sim;
      bestSkill = existing.name;
    }
    if (intersection >= 3 && sim >= 0.45) {
      return {
        overlaps: true,
        overlappingSkill: existing.name,
        similarity: Number(sim.toFixed(2)),
        reason: `High conceptual overlap (${Math.round(sim * 100)}%) with active skill '${existing.name}' (${existing.source})`,
      };
    }
  }

  return {
    overlaps: false,
    overlappingSkill: bestSkill,
    similarity: Number(maxSim.toFixed(2)),
  };
}

/**
 * Normalizes and checks whether a skill source (GitHub owner/repo, URL, skills.sh, or local catalog dir)
 * is permitted by the configured curated allowlist.
 */
export function isSourceAllowlisted(source: string, allowlist: readonly string[], catalogPaths: readonly string[] = []): boolean {
  const norm = source.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  for (const entry of allowlist) {
    const allowed = entry.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
    if (!allowed) continue;
    if (norm === allowed || norm.startsWith(`${allowed}/`) || norm.startsWith(`${allowed}:`)) {
      return true;
    }
    // Check resolved absolute path match for local org catalogs
    if (path.isAbsolute(source) || source.startsWith(".") || path.isAbsolute(entry) || entry.startsWith(".")) {
      const rSrc = path.resolve(source);
      const rAllow = path.resolve(entry);
      if (rSrc === rAllow || rSrc.startsWith(`${rAllow}${path.sep}`)) return true;
    }
  }
  for (const cat of catalogPaths) {
    const rSrc = path.resolve(source);
    const rCat = path.resolve(cat);
    if (rSrc === rCat || rSrc.startsWith(`${rCat}${path.sep}`)) return true;
  }
  return false;
}

/**
 * Extracts technology and domain signals from context.yaml, tickets, spec/design, and repo manifests.
 */
export function extractProjectTechSignals(
  rootDir: string,
  project: LoadedProject,
): { techTokens: string[]; allTokens: Set<string> } {
  const chunks: string[] = [];
  chunks.push(project.context.initiative?.id ?? "");
  chunks.push(project.context.initiative?.title ?? "");
  chunks.push(project.context.initiative?.goal ?? "");
  chunks.push(JSON.stringify(project.context.discovery?.entities ?? []));
  chunks.push(JSON.stringify(project.context.discovery?.seams ?? []));
  chunks.push(JSON.stringify(project.context.discovery?.risks ?? []));
  chunks.push(JSON.stringify(project.context.decisions ?? []));

  // Read human requirements in inputs/ and issue tickets in .sdd/tickets/
  for (const relDir of ["inputs", ".sdd/tickets"]) {
    const dir = path.join(rootDir, relDir);
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
        chunks.push(fs.readFileSync(path.join(dir, f), "utf8").slice(0, 6000));
      }
    }
  }

  // Read spec & design if present
  for (const rel of [project.context.artifacts?.spec_path, project.context.artifacts?.design_path, "odps.yaml"]) {
    if (!rel) continue;
    const full = path.join(rootDir, rel);
    if (fs.existsSync(full)) {
      chunks.push(fs.readFileSync(full, "utf8").slice(0, 8000));
    }
  }

  // Inspect repo manifest markers
  const manifestMarkers: Array<{ file: string; extra: string }> = [
    { file: "pyproject.toml", extra: "python pytest" },
    { file: "requirements.txt", extra: "python" },
    { file: "dbt_project.yml", extra: "dbt sql" },
    { file: "package.json", extra: "typescript javascript" },
    { file: "Dockerfile", extra: "docker" },
    { file: "Cargo.toml", extra: "rust" },
    { file: "go.mod", extra: "golang" },
  ];
  for (const m of manifestMarkers) {
    const full = path.join(rootDir, m.file);
    if (fs.existsSync(full)) {
      chunks.push(m.extra);
      chunks.push(fs.readFileSync(full, "utf8").slice(0, 4000));
    }
  }

  // Check for Power BI .pbip or Terraform .tf files at top level
  try {
    const topEntries = fs.readdirSync(rootDir);
    if (topEntries.some((e) => e.endsWith(".pbip"))) chunks.push("powerbi pbip tmdl dax");
    if (topEntries.some((e) => e.endsWith(".tf"))) chunks.push("terraform");
  } catch {
    // ignore
  }

  const allTokens = tokenizeText(chunks.join("\n"));
  const techTokens = [...allTokens].filter((t) => KNOWN_TECH_KEYWORDS.has(t)).sort();
  return { techTokens, allTokens };
}

function scoreCandidate(
  name: string,
  description: string,
  body: string,
  signals: { techTokens: string[]; allTokens: Set<string> },
): { score: number; matchedSignals: string[] } {
  const headerTokens = tokenizeText(`${name} ${description}`);
  const bodySampleTokens = tokenizeText(body.slice(0, 1500));
  const techSet = new Set(signals.techTokens);
  const matched = new Set<string>();
  let score = 0;

  for (const tok of headerTokens) {
    if (techSet.has(tok)) {
      score += 4;
      matched.add(tok);
    } else if (signals.allTokens.has(tok) && tok.length >= 4) {
      score += 1;
      matched.add(tok);
    }
  }
  for (const tok of bodySampleTokens) {
    if (techSet.has(tok) && !matched.has(tok)) {
      score += 2;
      matched.add(tok);
    }
  }
  return { score, matchedSignals: [...matched].sort() };
}

function walkSkillFiles(dirPath: string, maxDepth = 4): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const results: string[] = [];
  const walk = (cur: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".venv") continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        const skillMd = path.join(full, "SKILL.md");
        if (fs.existsSync(skillMd)) {
          results.push(skillMd);
        } else {
          walk(full, depth + 1);
        }
      }
    }
  };
  walk(dirPath, 0);
  return results;
}

function hashDirectorySha256(dirPath: string): { sha256: string; files: string[] } {
  const files: string[] = [];
  const walk = (cur: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push(path.relative(dirPath, full).replaceAll(path.sep, "/"));
      }
    }
  };
  walk(dirPath);
  const hash = crypto.createHash("sha256");
  for (const rel of files) {
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(dirPath, rel)));
    hash.update("\0");
  }
  return { sha256: hash.digest("hex"), files };
}

function copyDirRecursive(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function readProductSkillsLock(rootDir: string): ProductSkillsLock {
  const lockPath = path.join(rootDir, ".sdd/skills-lock.json");
  if (!fs.existsSync(lockPath)) {
    return { version: 1, updated_at: new Date().toISOString(), skills: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as ProductSkillsLock;
    return {
      version: parsed.version ?? 1,
      updated_at: parsed.updated_at ?? new Date().toISOString(),
      skills: parsed.skills ?? {},
    };
  } catch {
    return { version: 1, updated_at: new Date().toISOString(), skills: {} };
  }
}

export function writeProductSkillsLock(rootDir: string, lock: ProductSkillsLock): string {
  const lockPath = path.join(rootDir, ".sdd/skills-lock.json");
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  lock.updated_at = new Date().toISOString();
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n", "utf8");
  return lockPath;
}

/**
 * Verifies every pinned skill in `<product>/.sdd/skills-lock.json` against its on-disk SHA-256.
 */
export function verifyProductSkillsLock(rootDir: string): ProductSkillLockVerification {
  const lock = readProductSkillsLock(rootDir);
  const entries = Object.values(lock.skills);
  const failures: string[] = [];

  for (const entry of entries) {
    const skillDir = path.join(rootDir, ".sdd/skills", entry.name);
    if (!fs.existsSync(skillDir) || !fs.existsSync(path.join(skillDir, "SKILL.md"))) {
      failures.push(`Pinned product skill '${entry.name}' is missing from .sdd/skills/${entry.name}/SKILL.md`);
      continue;
    }
    const { sha256 } = hashDirectorySha256(skillDir);
    if (sha256 !== entry.sha256) {
      failures.push(
        `Product skill '${entry.name}' SHA-256 drift detected (locked=${entry.sha256.slice(0, 12)}, disk=${sha256.slice(0, 12)})`,
      );
    }
  }
  return { ok: failures.length === 0, checked: entries.length, failures };
}

async function fetchGitHubRepoSkills(
  repo: string,
  signals: { techTokens: string[]; allTokens: Set<string> },
): Promise<Array<{ name: string; description: string; rawContent: string; commit: string; source: string; remoteRawUrl: string }>> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return [];
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "sdd-forge-skill-scout",
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const treeResp = await fetch(`https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`, {
      headers,
      signal: controller.signal,
    });
    if (!treeResp.ok) return [];
    const treeData = (await treeResp.json()) as { sha?: string; tree?: Array<{ path: string; type: string }> };
    const commitSha = treeData.sha ?? "HEAD";
    const skillPaths = (treeData.tree ?? [])
      .filter((item) => item.type === "blob" && (item.path === "SKILL.md" || item.path.endsWith("/SKILL.md")))
      .map((item) => item.path);

    // Pre-filter paths by signal keywords so we don't make dozens of unnecessary raw fetches
    const prioritized = skillPaths
      .map((p) => {
        const toks = tokenizeText(p);
        let hits = 0;
        for (const t of toks) {
          if (signals.techTokens.includes(t)) hits += 3;
          else if (signals.allTokens.has(t)) hits += 1;
        }
        return { path: p, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 8);

    const out: Array<{ name: string; description: string; rawContent: string; commit: string; source: string; remoteRawUrl: string }> = [];
    for (const item of prioritized) {
      const rawUrl = `https://raw.githubusercontent.com/${repo}/${commitSha}/${item.path}`;
      const rawResp = await fetch(rawUrl, { headers: { "User-Agent": "sdd-forge-skill-scout" }, signal: controller.signal });
      if (!rawResp.ok) continue;
      const rawContent = await rawResp.text();
      const parsed = parseSkillFrontmatter(rawContent);
      if (!parsed) continue;
      out.push({
        name: parsed.name,
        description: parsed.description,
        rawContent,
        commit: commitSha,
        source: `${repo}/${path.dirname(item.path)}`,
        remoteRawUrl: rawUrl,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Discovers, scores, safety-scans, and deduplicates candidate skills for the active Data Product.
 */
export async function discoverSkillCandidates(
  rootDir: string,
  project: LoadedProject,
  scoutCfg?: SkillScoutConfig,
  extraCatalogPaths: string[] = [],
): Promise<{ detectedSignals: string[]; candidates: SkillCandidate[] }> {
  const cfg = scoutCfg ?? project.config.factory?.skill_scout ?? {};
  const allowlist = cfg.allowlist?.length ? cfg.allowlist : [...DEFAULT_SKILL_SCOUT_ALLOWLIST];
  const catalogPaths = [...(cfg.catalog_paths ?? []), ...extraCatalogPaths];
  const signals = extractProjectTechSignals(rootDir, project);
  const candidates: SkillCandidate[] = [];
  const seenKey = new Set<string>();

  // 1. Scan configured local catalogs (org mirrors, local skillpacks, or local paths in allowlist)
  const localCatalogDirs = new Set<string>();
  for (const p of catalogPaths) {
    const resolved = path.isAbsolute(p) ? p : path.resolve(rootDir, p);
    if (fs.existsSync(resolved)) localCatalogDirs.add(resolved);
  }
  for (const a of allowlist) {
    if (a.startsWith("/") || a.startsWith("./") || a.startsWith("../")) {
      const resolved = path.isAbsolute(a) ? a : path.resolve(rootDir, a);
      if (fs.existsSync(resolved)) localCatalogDirs.add(resolved);
    }
  }

  for (const catDir of localCatalogDirs) {
    const isAllowlistedCat = isSourceAllowlisted(catDir, allowlist, []);
    for (const skillMd of walkSkillFiles(catDir)) {
      const rawContent = fs.readFileSync(skillMd, "utf8");
      const parsed = parseSkillFrontmatter(rawContent);
      if (!parsed) continue;
      const slug = slugifySkillName(parsed.name);
      const skillDir = path.dirname(skillMd);
      const key = `${slug}:${skillDir}`;
      if (seenKey.has(key)) continue;
      seenKey.add(key);

      const { score, matchedSignals } = scoreCandidate(parsed.name, parsed.description, parsed.body, signals);
      if (score < 3) continue;

      candidates.push({
        name: parsed.name,
        slug,
        description: parsed.description,
        source: skillDir,
        sourceKind: "local-catalog",
        allowlisted: isAllowlistedCat,
        localDir: skillDir,
        rawContent,
        score,
        matchedSignals,
        safety: scanSkillSafety(rawContent),
        overlap: checkSkillOverlap({ name: parsed.name, description: parsed.description }, project.skills),
      });
    }
  }

  // 2. Query remote allowlisted GitHub repos unless offline mode is enabled
  if (!cfg.offline) {
    const githubRepos = allowlist.filter((a) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(a));
    for (const repo of githubRepos) {
      const remoteSkills = await fetchGitHubRepoSkills(repo, signals);
      for (const rs of remoteSkills) {
        const slug = slugifySkillName(rs.name);
        const key = `${slug}:${rs.source}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        const parsed = parseSkillFrontmatter(rs.rawContent);
        if (!parsed) continue;
        const { score, matchedSignals } = scoreCandidate(parsed.name, parsed.description, parsed.body, signals);
        if (score < 3) continue;

        candidates.push({
          name: parsed.name,
          slug,
          description: parsed.description,
          source: rs.source,
          sourceKind: "github-repo",
          allowlisted: true,
          commit: rs.commit,
          remoteRawUrl: rs.remoteRawUrl,
          rawContent: rs.rawContent,
          score,
          matchedSignals,
          safety: scanSkillSafety(rs.rawContent),
          overlap: checkSkillOverlap({ name: parsed.name, description: parsed.description }, project.skills),
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug));
  return { detectedSignals: signals.techTokens, candidates };
}

function appendScoutAuditRow(rootDir: string, project: LoadedProject, verdict: "PASS" | "FAIL", detail: string): void {
  const auditRel = project.context.artifacts?.audit_trail_path;
  if (!auditRel) return;
  const full = path.join(rootDir, auditRel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  if (!fs.existsSync(full)) {
    fs.writeFileSync(full, "timestamp\tstage\tactor\tcommand\tverdict\tdetail\n", "utf8");
  }
  const clean = detail.replace(/[\t\r\n]+/g, " ").slice(0, 300);
  fs.appendFileSync(full, `${new Date().toISOString()}\tskill_scout\tfactory:skill_scout\tsdd-skills:scout\t${verdict}\t${clean}\n`, "utf8");
}

function writeSkillScoutProposal(
  rootDir: string,
  hookStage: SkillScoutHookStage,
  detectedSignals: string[],
  pending: SkillCandidate[],
): string {
  const relPath = ".sdd/audit/skill-scout-proposal.md";
  const full = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const lines = [
    `# Skill Scout Proposal (Human Approval Required)`,
    ``,
    `- **Hook Stage:** \`${hookStage}\``,
    `- **Generated At:** ${new Date().toISOString()}`,
    `- **Detected Stack Signals:** ${detectedSignals.length > 0 ? detectedSignals.map((s) => `\`${s}\``).join(", ") : "none"}`,
    ``,
    `The following candidate skill(s) matched this Data Product's tech stack and passed the static safety scan, but originate from **non-allowlisted** source(s). Review before approving:`,
    ``,
  ];
  for (const c of pending) {
    lines.push(`## \`${c.name}\``);
    lines.push(`- **Source:** \`${c.source}\``);
    lines.push(`- **Score / Signals:** ${c.score} (${c.matchedSignals.join(", ")})`);
    lines.push(`- **Static Safety Scan:** PASS (0 blocking findings)`);
    lines.push(`- **Overlap Check:** PASS (no overlap with active core/pack/upstream skills)`);
    lines.push(`- **Description:** ${c.description}`);
    lines.push(`- **Approve & Install Command:**`);
    lines.push("  ```bash");
    lines.push(`  bun run skills add "${c.source}" --allow-unknown`);
    lines.push("  ```");
    lines.push("");
  }
  fs.writeFileSync(full, lines.join("\n"), "utf8");
  return relPath;
}

/**
 * Runs the opt-in Skill Scout: discovers relevant tech skills, runs static safety scanning
 * and overlap deduplication, optionally installs & SHA-pins allowlisted skills into
 * `<product>/.sdd/skills/` + `.sdd/skills-lock.json`, compiles projections, and writes a
 * human-approval proposal for any non-allowlisted candidates.
 */
export async function runSkillScout(
  rootDir: string,
  project: LoadedProject,
  opts?: {
    apply?: boolean;
    hookStage?: SkillScoutHookStage;
    scoutConfig?: SkillScoutConfig;
    extraCatalogPaths?: string[];
    initiativeId?: string;
    skipCompile?: boolean;
  },
): Promise<SkillScoutResult> {
  const cfg: SkillScoutConfig = {
    ...(project.config.factory?.skill_scout ?? {}),
    ...(opts?.scoutConfig ?? {}),
  };
  const hookStage: SkillScoutHookStage = opts?.hookStage ?? cfg.hook_stage ?? "post_requirements";
  const maxSkills = cfg.max_skills ?? 3;
  const requireApprovalForUnknown = cfg.require_approval_for_unknown !== false;
  const apply = Boolean(opts?.apply);

  const { detectedSignals, candidates } = await discoverSkillCandidates(rootDir, project, cfg, opts?.extraCatalogPaths ?? []);

  const blockedUnsafe: SkillScoutResult["blockedUnsafe"] = [];
  const skippedOverlap: SkillScoutResult["skippedOverlap"] = [];
  const eligibleAllowlisted: SkillCandidate[] = [];
  const eligibleUnknown: SkillCandidate[] = [];

  for (const cand of candidates) {
    if (!cand.safety.safe) {
      blockedUnsafe.push({ name: cand.name, source: cand.source, findings: cand.safety.findings });
      continue;
    }
    if (cand.overlap.overlaps) {
      skippedOverlap.push({
        name: cand.name,
        source: cand.source,
        overlappingSkill: cand.overlap.overlappingSkill ?? "unknown",
        reason: cand.overlap.reason ?? "overlaps active skill",
      });
      continue;
    }
    if (cand.allowlisted || !requireApprovalForUnknown) {
      eligibleAllowlisted.push(cand);
    } else {
      eligibleUnknown.push(cand);
    }
  }

  // Respect existing scouted skill count cap
  const lock = readProductSkillsLock(rootDir);
  const existingScoutCount = Object.values(lock.skills).filter((s) => s.origin === "scout").length;
  const remainingSlots = Math.max(0, maxSkills - existingScoutCount);
  const selectedAuto = eligibleAllowlisted.slice(0, remainingSlots);
  const selectedUnknown = eligibleUnknown.slice(0, maxSkills);

  const installed: SkillScoutResult["installed"] = [];
  let proposalPath: string | undefined;
  let compiledCount: number | undefined;

  if (apply && selectedAuto.length > 0) {
    const productSkillsRoot = path.join(rootDir, ".sdd/skills");
    fs.mkdirSync(productSkillsRoot, { recursive: true });
    for (const cand of selectedAuto) {
      const destDir = path.join(productSkillsRoot, cand.slug);
      if (cand.localDir && fs.existsSync(cand.localDir)) {
        copyDirRecursive(cand.localDir, destDir);
      } else {
        fs.mkdirSync(destDir, { recursive: true });
        fs.writeFileSync(path.join(destDir, "SKILL.md"), cand.rawContent, "utf8");
      }
      const { sha256, files } = hashDirectorySha256(destDir);
      const entry: ProductSkillLockEntry = {
        name: cand.slug,
        origin: "scout",
        source: cand.source,
        commit: cand.commit,
        sha256,
        safety_scan: "pass",
        installed_at: new Date().toISOString(),
        hook_stage: hookStage,
        files,
      };
      lock.skills[cand.slug] = entry;
      installed.push({
        name: cand.slug,
        source: cand.source,
        sha256,
        path: `.sdd/skills/${cand.slug}/SKILL.md`,
        matchedSignals: cand.matchedSignals,
      });
    }
    writeProductSkillsLock(rootDir, lock);

    if (!opts?.skipCompile) {
      try {
        const compiled = compileProject({ rootDir, initiativeId: opts?.initiativeId });
        compiledCount = compiled.created.length + compiled.updated.length;
      } catch {
        // Minimal test fixture without full adapters
      }
    }

    appendScoutAuditRow(
      rootDir,
      project,
      "PASS",
      `Installed ${installed.length} product skill(s) at ${hookStage}: ${installed.map((i) => `${i.name}@${i.sha256.slice(0, 8)}`).join(", ")}`,
    );
  }

  if (selectedUnknown.length > 0 && apply) {
    proposalPath = writeSkillScoutProposal(rootDir, hookStage, detectedSignals, selectedUnknown);
    appendScoutAuditRow(
      rootDir,
      project,
      "PASS",
      `Proposed ${selectedUnknown.length} non-allowlisted skill(s) for human review at ${proposalPath}`,
    );
  }

  return {
    hookStage,
    applied: apply,
    detectedSignals,
    installed,
    recommended: selectedAuto.map((c) => ({
      name: c.name,
      source: c.source,
      score: c.score,
      matchedSignals: c.matchedSignals,
      allowlisted: c.allowlisted,
    })),
    pendingApproval: selectedUnknown.map((c) => ({
      name: c.name,
      source: c.source,
      score: c.score,
      matchedSignals: c.matchedSignals,
    })),
    skippedOverlap,
    blockedUnsafe,
    proposalPath,
    compiledCount,
  };
}

/**
 * Manually installs a local skill directory, local SKILL.md, local skillpack folder, or
 * allowlisted GitHub skill (`owner/repo/path/to/skill`) into `<product>/.sdd/skills/`,
 * enforcing static safety scan, SHA-256 lockfile pinning, and recompilation.
 */
export async function addProductSkill(
  rootDir: string,
  sourceInput: string,
  opts?: { allowUnknown?: boolean; skipCompile?: boolean; initiativeId?: string },
): Promise<{
  installed: Array<{ name: string; sha256: string; path: string }>;
  compiledCount?: number;
}> {
  const project = loadProject(rootDir, opts?.initiativeId ? { initiativeId: opts.initiativeId } : undefined);
  const cfg = project.config.factory?.skill_scout ?? {};
  const allowlist = cfg.allowlist?.length ? cfg.allowlist : [...DEFAULT_SKILL_SCOUT_ALLOWLIST];
  const lock = readProductSkillsLock(rootDir);
  const productSkillsRoot = path.join(rootDir, ".sdd/skills");
  const installed: Array<{ name: string; sha256: string; path: string }> = [];

  const resolvedLocal = path.isAbsolute(sourceInput) ? sourceInput : path.resolve(rootDir, sourceInput);
  if (fs.existsSync(resolvedLocal)) {
    const stat = fs.statSync(resolvedLocal);
    let skillFiles: string[] = [];
    if (stat.isFile() && path.basename(resolvedLocal) === "SKILL.md") {
      skillFiles = [resolvedLocal];
    } else if (stat.isDirectory()) {
      const directSkill = path.join(resolvedLocal, "SKILL.md");
      skillFiles = fs.existsSync(directSkill) ? [directSkill] : walkSkillFiles(resolvedLocal);
    }
    if (skillFiles.length === 0) {
      throw new Error(`No SKILL.md found at local path: ${sourceInput}`);
    }

    fs.mkdirSync(productSkillsRoot, { recursive: true });
    for (const skillMd of skillFiles) {
      const rawContent = fs.readFileSync(skillMd, "utf8");
      const safety = scanSkillSafety(rawContent);
      if (!safety.safe) {
        throw new Error(
          `Blocked unsafe skill '${skillMd}': ${safety.findings.map((f) => `[${f.rule}] ${f.detail}`).join("; ")}`,
        );
      }
      const parsed = parseSkillFrontmatter(rawContent);
      if (!parsed) {
        throw new Error(`Invalid SKILL.md frontmatter (missing name/description): ${skillMd}`);
      }
      const slug = slugifySkillName(parsed.name);
      const srcDir = path.dirname(skillMd);
      const destDir = path.join(productSkillsRoot, slug);
      copyDirRecursive(srcDir, destDir);
      const { sha256, files } = hashDirectorySha256(destDir);
      lock.skills[slug] = {
        name: slug,
        origin: "manual",
        source: srcDir,
        sha256,
        safety_scan: "pass",
        installed_at: new Date().toISOString(),
        files,
      };
      installed.push({ name: slug, sha256, path: `.sdd/skills/${slug}/SKILL.md` });
    }
  } else {
    // Remote GitHub spec: owner/repo/path/to/skill
    const cleanRef = sourceInput.replace(/^https?:\/\/github\.com\//, "").replace(/\/blob\/[^/]+\//, "/");
    const parts = cleanRef.split("/").filter(Boolean);
    if (parts.length < 3) {
      throw new Error(
        `Source '${sourceInput}' not found locally and not a valid remote skill spec (expected 'owner/repo/path/to/skill').`,
      );
    }
    const repo = `${parts[0]}/${parts[1]}`;
    const skillSubpath = parts.slice(2).join("/").replace(/\/SKILL\.md$/, "");
    if (!opts?.allowUnknown && !isSourceAllowlisted(repo, allowlist, cfg.catalog_paths ?? [])) {
      throw new Error(
        `Source repo '${repo}' is not in factory.skill_scout.allowlist. Review it carefully and re-run with --allow-unknown to approve.`,
      );
    }
    const rawUrl = `https://raw.githubusercontent.com/${repo}/HEAD/${skillSubpath}/SKILL.md`;
    const resp = await fetch(rawUrl, { headers: { "User-Agent": "sdd-forge-skill-scout" } });
    if (!resp.ok) {
      throw new Error(`Failed to fetch remote skill from ${rawUrl} (HTTP ${resp.status})`);
    }
    const rawContent = await resp.text();
    const safety = scanSkillSafety(rawContent);
    if (!safety.safe) {
      throw new Error(
        `Blocked unsafe remote skill '${sourceInput}': ${safety.findings.map((f) => `[${f.rule}] ${f.detail}`).join("; ")}`,
      );
    }
    const parsed = parseSkillFrontmatter(rawContent);
    if (!parsed) {
      throw new Error(`Remote SKILL.md at ${rawUrl} is missing required YAML frontmatter (name & description).`);
    }
    const slug = slugifySkillName(parsed.name);
    const destDir = path.join(productSkillsRoot, slug);
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(path.join(destDir, "SKILL.md"), rawContent, "utf8");
    const { sha256, files } = hashDirectorySha256(destDir);
    lock.skills[slug] = {
      name: slug,
      origin: "manual",
      source: `${repo}/${skillSubpath}`,
      commit: "HEAD",
      sha256,
      safety_scan: "pass",
      installed_at: new Date().toISOString(),
      files,
    };
    installed.push({ name: slug, sha256, path: `.sdd/skills/${slug}/SKILL.md` });
  }

  writeProductSkillsLock(rootDir, lock);
  let compiledCount: number | undefined;
  if (!opts?.skipCompile) {
    try {
      const compiled = compileProject({ rootDir, initiativeId: opts?.initiativeId });
      compiledCount = compiled.created.length + compiled.updated.length;
    } catch {
      // Minimal test fixture
    }
  }
  appendScoutAuditRow(
    rootDir,
    project,
    "PASS",
    `Manually added ${installed.length} product skill(s): ${installed.map((i) => `${i.name}@${i.sha256.slice(0, 8)}`).join(", ")}`,
  );
  return { installed, compiledCount };
}

function findFrameworkRoot(startDir: string): string {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth <= 6; depth++) {
    if (fs.existsSync(path.join(cur, "skills/core")) && fs.existsSync(path.join(cur, "skills/packs"))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir);
}

/**
 * Promotes a proven product-scoped skill from `<product>/.sdd/skills/<name>` into the shared
 * framework catalog (`skills/packs/<pack>/skills/<name>` or `skills/core/<name>`).
 */
export function promoteProductSkill(
  rootDir: string,
  skillName: string,
  opts?: { packId?: string; overwrite?: boolean; frameworkRoot?: string },
): { promotedPath: string; targetScope: string; sha256: string } {
  const slug = slugifySkillName(skillName);
  const srcDir = path.join(rootDir, ".sdd/skills", slug);
  const skillMd = path.join(srcDir, "SKILL.md");
  if (!fs.existsSync(skillMd)) {
    throw new Error(`Product skill '${slug}' not found at ${srcDir}`);
  }
  const rawContent = fs.readFileSync(skillMd, "utf8");
  const safety = scanSkillSafety(rawContent);
  if (!safety.safe) {
    throw new Error(
      `Cannot promote unsafe skill '${slug}': ${safety.findings.map((f) => `[${f.rule}] ${f.detail}`).join("; ")}`,
    );
  }

  const fwRoot = opts?.frameworkRoot ? path.resolve(opts.frameworkRoot) : findFrameworkRoot(rootDir);
  const destDir = opts?.packId
    ? path.join(fwRoot, "skills/packs", opts.packId, "skills", slug)
    : path.join(fwRoot, "skills/core", slug);

  if (fs.existsSync(destDir) && !opts?.overwrite) {
    throw new Error(`Target framework skill already exists at ${destDir} (pass --overwrite to replace).`);
  }

  copyDirRecursive(srcDir, destDir);
  const { sha256 } = hashDirectorySha256(destDir);
  return {
    promotedPath: path.relative(fwRoot, destDir).replaceAll(path.sep, "/"),
    targetScope: opts?.packId ? `pack:${opts.packId}` : "core",
    sha256,
  };
}
