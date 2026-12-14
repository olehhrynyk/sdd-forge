import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface UpstreamSkillEntry {
  source_path: string;
  name: string;
  stage_binding?: string;
}

export interface UpstreamFileEntry {
  source_path: string;
  target_path: string;
  executable?: boolean;
}

export interface UpstreamSource {
  id: string;
  repo: string;
  commit: string;
  license?: string;
  sync_mode?: "curated" | "all";
  skill_dirs?: string[];
  agent_dirs?: string[];
  exclude?: string[];
  skills?: UpstreamSkillEntry[];
  files?: UpstreamFileEntry[];
}

export interface UpstreamManifest {
  version: string;
  destination_root: string;
  sources: UpstreamSource[];
}

export interface UpstreamLockfile {
  version: string;
  synced_at: string;
  sources: Record<string, { repo: string; commit: string; license?: string; sync_mode?: "curated" | "all" }>;
  files: Record<string, { source: string; sha256: string }>;
}

function sha256File(filePath: string): string {
  const bytes = fs.readFileSync(filePath);
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

function walkFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, acc);
    } else {
      acc.push(full);
    }
  }
  return acc;
}

function runGit(args: string[], cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    const err = new TextDecoder().decode(proc.stderr).trim();
    throw new Error(`git ${args.join(" ")} failed: ${err}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

export function readUpstreamManifest(rootDir: string): UpstreamManifest {
  const manifestPath = path.join(rootDir, ".sdd/upstream.yaml");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Upstream manifest not found at ${manifestPath}`);
  }
  return Bun.YAML.parse(fs.readFileSync(manifestPath, "utf8")) as UpstreamManifest;
}

function discoverAssetsInCheckout(
  checkoutDir: string,
  source: UpstreamSource,
): { skills: UpstreamSkillEntry[]; agentFiles: UpstreamFileEntry[] } {
  const exclude = new Set(source.exclude ?? []);
  const curatedMap = new Map((source.skills ?? []).map((s) => [s.name, s]));
  const discoveredSkills = new Map<string, UpstreamSkillEntry>();

  for (const relDir of source.skill_dirs ?? []) {
    const absDir = path.join(checkoutDir, relDir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      if (exclude.has(entry.name)) continue;
      const skillMd = path.join(absDir, entry.name, "SKILL.md");
      if (!fs.existsSync(skillMd)) continue;
      const curated = curatedMap.get(entry.name);
      discoveredSkills.set(entry.name, {
        source_path: `${relDir}/${entry.name}`,
        name: entry.name,
        stage_binding: curated?.stage_binding,
      });
    }
  }

  const agentFiles: UpstreamFileEntry[] = [];
  for (const relDir of source.agent_dirs ?? []) {
    const absDir = path.join(checkoutDir, relDir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      agentFiles.push({
        source_path: `${relDir}/${entry.name}`,
        target_path: `agents/${entry.name}`,
      });
    }
  }

  return {
    skills: [...discoveredSkills.values()].sort((a, b) => a.name.localeCompare(b.name)),
    agentFiles,
  };
}

function resolveRepoCheckout(
  source: UpstreamSource,
  options: { upgrade: boolean; cacheDir?: string; tempDirs: string[] },
): { checkoutDir: string; resolvedCommit: string } {
  if (options.cacheDir) {
    const candidateNames = [source.id, `${source.id}-skills`, `${source.id}-claude`, `${source.id}-agent-skills`];
    for (const dirName of candidateNames) {
      const candidate = path.join(options.cacheDir, dirName);
      if (fs.existsSync(path.join(candidate, ".git"))) {
        const head = runGit(["rev-parse", "HEAD"], candidate);
        if (options.upgrade || head === source.commit) {
          return { checkoutDir: candidate, resolvedCommit: head };
        }
      }
    }
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `sdd-upstream-${source.id}-`));
  options.tempDirs.push(tmp);

  if (options.upgrade) {
    runGit(["clone", "--depth", "1", source.repo, tmp]);
    const head = runGit(["rev-parse", "HEAD"], tmp);
    return { checkoutDir: tmp, resolvedCommit: head };
  }

  runGit(["init", "-q"], tmp);
  runGit(["remote", "add", "origin", source.repo], tmp);
  runGit(["fetch", "--depth", "1", "origin", source.commit], tmp);
  runGit(["checkout", "-q", "FETCH_HEAD"], tmp);
  return { checkoutDir: tmp, resolvedCommit: source.commit };
}

/**
 * Read-only upstream discovery: checks latest (or pinned) upstream repos and reports
 * all available skills vs. currently synced skills without mutating disk.
 */
export function discoverUpstream(options: {
  rootDir: string;
  upgrade?: boolean;
  sourceFilter?: string;
  cacheDir?: string;
}): Array<{
  id: string;
  pinnedCommit: string;
  resolvedCommit: string;
  totalAvailable: number;
  currentlySynced: number;
  newSkills: string[];
}> {
  const rootDir = path.resolve(options.rootDir);
  const manifest = readUpstreamManifest(rootDir);
  const destRoot = path.join(rootDir, manifest.destination_root);
  const tempDirs: string[] = [];
  const reports: Array<{
    id: string;
    pinnedCommit: string;
    resolvedCommit: string;
    totalAvailable: number;
    currentlySynced: number;
    newSkills: string[];
  }> = [];

  try {
    for (const source of manifest.sources) {
      if (options.sourceFilter && source.id !== options.sourceFilter) continue;
      const { checkoutDir, resolvedCommit } = resolveRepoCheckout(source, {
        upgrade: options.upgrade ?? true,
        cacheDir: options.cacheDir,
        tempDirs,
      });
      const { skills } = discoverAssetsInCheckout(checkoutDir, source);
      const sourceDest = path.join(destRoot, source.id);
      const syncedNames = new Set<string>();
      if (fs.existsSync(sourceDest)) {
        for (const entry of fs.readdirSync(sourceDest, { withFileTypes: true })) {
          if (entry.isDirectory() && fs.existsSync(path.join(sourceDest, entry.name, "SKILL.md"))) {
            syncedNames.add(entry.name);
          }
        }
      }
      const newSkills = skills.map((s) => s.name).filter((name) => !syncedNames.has(name));
      reports.push({
        id: source.id,
        pinnedCommit: source.commit,
        resolvedCommit,
        totalAvailable: skills.length,
        currentlySynced: syncedNames.size,
        newSkills,
      });
    }
    return reports;
  } finally {
    for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  }
}

export function syncUpstream(options: {
  rootDir: string;
  upgrade?: boolean;
  allSkills?: boolean;
  sourceFilter?: string;
  cacheDir?: string;
}): {
  syncedFiles: number;
  sources: Array<{
    id: string;
    mode: "curated" | "all";
    previousCommit: string;
    resolvedCommit: string;
    skillCount: number;
    fileCount: number;
  }>;
} {
  const rootDir = path.resolve(options.rootDir);
  const manifestPath = path.join(rootDir, ".sdd/upstream.yaml");
  const manifest = readUpstreamManifest(rootDir);
  const destRoot = path.join(rootDir, manifest.destination_root);
  const lockPath = path.join(destRoot, ".upstream-lock.json");
  const tempDirs: string[] = [];

  // Preserve existing lock entries for untouched sources when --source filter is used
  const prevLock: UpstreamLockfile | null =
    options.sourceFilter && fs.existsSync(lockPath)
      ? (JSON.parse(fs.readFileSync(lockPath, "utf8")) as UpstreamLockfile)
      : null;

  const lock: UpstreamLockfile = {
    version: manifest.version,
    synced_at: new Date().toISOString(),
    sources: prevLock ? { ...prevLock.sources } : {},
    files: prevLock
      ? Object.fromEntries(Object.entries(prevLock.files).filter(([, m]) => m.source !== options.sourceFilter))
      : {},
  };

  const summary: Array<{
    id: string;
    mode: "curated" | "all";
    previousCommit: string;
    resolvedCommit: string;
    skillCount: number;
    fileCount: number;
  }> = [];

  try {
    if (!options.sourceFilter) {
      fs.rmSync(destRoot, { recursive: true, force: true });
    }
    fs.mkdirSync(destRoot, { recursive: true });

    let manifestUpdated = false;

    for (const source of manifest.sources) {
      if (options.sourceFilter && source.id !== options.sourceFilter) continue;

      const prevCommit = source.commit;
      const effectiveMode: "curated" | "all" = options.allSkills ? "all" : source.sync_mode ?? "curated";
      const { checkoutDir, resolvedCommit } = resolveRepoCheckout(source, {
        upgrade: Boolean(options.upgrade),
        cacheDir: options.cacheDir,
        tempDirs,
      });

      if (options.upgrade && resolvedCommit !== source.commit) {
        source.commit = resolvedCommit;
        manifestUpdated = true;
      }

      lock.sources[source.id] = {
        repo: source.repo,
        commit: resolvedCommit,
        license: source.license,
        sync_mode: effectiveMode,
      };

      const sourceDest = path.join(destRoot, source.id);
      fs.rmSync(sourceDest, { recursive: true, force: true });
      fs.mkdirSync(sourceDest, { recursive: true });

      // Resolve skill & file lists depending on curated vs all discovery mode
      let skillsToCopy: UpstreamSkillEntry[] = source.skills ?? [];
      let filesToCopy: UpstreamFileEntry[] = [...(source.files ?? [])];

      if (effectiveMode === "all") {
        const discovered = discoverAssetsInCheckout(checkoutDir, source);
        skillsToCopy = discovered.skills;
        const existingTargets = new Set(filesToCopy.map((f) => f.target_path));
        for (const af of discovered.agentFiles) {
          if (!existingTargets.has(af.target_path)) {
            filesToCopy.push(af);
          }
        }
      }

      let skillCount = 0;
      for (const sk of skillsToCopy) {
        const srcDir = path.join(checkoutDir, sk.source_path);
        if (!fs.existsSync(srcDir)) {
          throw new Error(`Upstream skill path not found in ${source.id}@${resolvedCommit}: ${sk.source_path}`);
        }
        const targetDir = path.join(sourceDest, sk.name);
        fs.cpSync(srcDir, targetDir, { recursive: true });
        for (const copiedFile of walkFiles(targetDir)) {
          const relFromDest = path.relative(destRoot, copiedFile).replaceAll(path.sep, "/");
          lock.files[relFromDest] = {
            source: source.id,
            sha256: sha256File(copiedFile),
          };
        }
        skillCount++;
      }

      let fileCount = 0;
      for (const f of filesToCopy) {
        const srcFile = path.join(checkoutDir, f.source_path);
        if (!fs.existsSync(srcFile)) {
          throw new Error(`Upstream file not found in ${source.id}@${resolvedCommit}: ${f.source_path}`);
        }
        const targetFile = path.join(sourceDest, f.target_path);
        fs.mkdirSync(path.dirname(targetFile), { recursive: true });
        fs.copyFileSync(srcFile, targetFile);
        if (f.executable) fs.chmodSync(targetFile, 0o755);
        const relFromDest = path.relative(destRoot, targetFile).replaceAll(path.sep, "/");
        lock.files[relFromDest] = {
          source: source.id,
          sha256: sha256File(targetFile),
        };
        fileCount++;
      }

      summary.push({
        id: source.id,
        mode: effectiveMode,
        previousCommit: prevCommit,
        resolvedCommit,
        skillCount,
        fileCount,
      });
    }

    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n", "utf8");

    if (manifestUpdated) {
      fs.writeFileSync(manifestPath, Bun.YAML.stringify(manifest, null, 2), "utf8");
    }

    return {
      syncedFiles: Object.keys(lock.files).length,
      sources: summary,
    };
  } finally {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
}

export function checkUpstreamIntegrity(rootDir: string): {
  ok: boolean;
  checkedFiles: number;
  errors: string[];
} {
  const resolvedRoot = path.resolve(rootDir);
  const errors: string[] = [];

  const manifestPath = path.join(resolvedRoot, ".sdd/upstream.yaml");
  if (!fs.existsSync(manifestPath)) {
    return { ok: true, checkedFiles: 0, errors: [] };
  }

  const manifest = readUpstreamManifest(resolvedRoot);
  const destRoot = path.join(resolvedRoot, manifest.destination_root);
  const lockPath = path.join(destRoot, ".upstream-lock.json");

  if (!fs.existsSync(lockPath)) {
    return {
      ok: false,
      checkedFiles: 0,
      errors: [`Missing upstream lockfile at ${manifest.destination_root}/.upstream-lock.json. Run 'bun run upstream:sync'.`],
    };
  }

  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as UpstreamLockfile;

  for (const source of manifest.sources) {
    const locked = lock.sources[source.id];
    if (!locked) {
      errors.push(`Upstream source '${source.id}' missing from lockfile`);
      continue;
    }
    if (locked.commit !== source.commit) {
      errors.push(`Upstream source '${source.id}' commit mismatch: manifest=${source.commit}, lock=${locked.commit}`);
    }
    if (locked.sync_mode !== "all") {
      for (const sk of source.skills ?? []) {
        const skillMd = path.join(destRoot, source.id, sk.name, "SKILL.md");
        if (!fs.existsSync(skillMd)) {
          errors.push(`Missing synced upstream skill: ${source.id}/${sk.name}/SKILL.md`);
        }
      }
    }
    for (const f of source.files ?? []) {
      const fp = path.join(destRoot, source.id, f.target_path);
      if (!fs.existsSync(fp)) {
        errors.push(`Missing synced upstream file: ${source.id}/${f.target_path}`);
      }
    }
  }

  const lockedSet = new Set(Object.keys(lock.files));
  for (const [rel, meta] of Object.entries(lock.files)) {
    const full = path.join(destRoot, rel);
    if (!fs.existsSync(full)) {
      errors.push(`Locked upstream file missing: ${manifest.destination_root}/${rel}`);
      continue;
    }
    const actualHash = sha256File(full);
    if (actualHash !== meta.sha256) {
      errors.push(
        `Upstream file modified locally (hand-edit forbidden): ${manifest.destination_root}/${rel}. Re-run 'bun run upstream:sync' or customize in skills/core/.`,
      );
    }
  }

  const diskFiles = walkFiles(destRoot)
    .map((f) => path.relative(destRoot, f).replaceAll(path.sep, "/"))
    .filter((rel) => rel !== ".upstream-lock.json");

  for (const rel of diskFiles) {
    if (!lockedSet.has(rel)) {
      errors.push(`Undeclared stray file in upstream directory: ${manifest.destination_root}/${rel}`);
    }
  }

  return {
    ok: errors.length === 0,
    checkedFiles: Object.keys(lock.files).length,
    errors,
  };
}
