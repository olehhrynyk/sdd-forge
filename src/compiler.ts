import fs from "node:fs";
import path from "node:path";
import { compileFactoryRunner } from "./adapters/factory-runners.ts";
import { compileRuntimeAdapter } from "./adapters/runtimes.ts";
import { compileSpecEngine, syncTasksFromSpecEngine } from "./adapters/spec-engines.ts";
import { resolveEffectiveGraphProvider } from "./context-graph.ts";
import {
  FRAMEWORK_ROOT,
  frameworkRef,
  frameworkVersion,
  isFrameworkRef,
  isInsideFramework,
  mcpServerCommand,
  resolveConfiguredPath,
  toInstalledCommands,
  toInstalledText,
  toProjectResources,
} from "./framework.ts";
import { collectInputsInventory, renderInputsManifestMarkdown } from "./inputs-manifest.ts";
import { computeTaskWaves, listInitiatives, loadProject, resolveEffectiveGates } from "./loader.ts";
import {
  appendBlock,
  BACKUP_DIR,
  COMPILE_MANIFEST,
  contentHash,
  escapesRoot,
  FileJournal,
  filePolicy,
  findBlock,
  formatJson,
  GENERATED_MARK,
  jsonEqual,
  jsonFragment,
  type JsonObject,
  mergeJsonEntries,
  optionalGroup,
  parseJsonObject,
  removeJsonEntries,
  renderBlock,
  splitFrontmatter,
  withoutBlock,
} from "./managed-files.ts";
import { BUILTIN_SPECIALIST_LENSES } from "./specialist-lenses.ts";
import type {
  ContextGraphProviderId,
  EmittedFile,
  FactoryMode,
  FactoryRunnerId,
  FactoryRunnerSelection,
  LoadedProject,
  RuntimeAdapterSpec,
  RuntimeId,
  SpecEngineId,
} from "./types.ts";
import { checkUpstreamIntegrity } from "./upstream.ts";

const KNOWN_SPEC_ENGINES: SpecEngineId[] = ["native-sdd", "openspec", "github-speckit", "kiro"];
const KNOWN_FACTORY_MODES: FactoryMode[] = ["none", "in-session", "headless", "all"];
const KNOWN_FACTORY_RUNNERS: FactoryRunnerId[] = ["local", "kestra", "symphony"];

export interface StackSelectionOverride {
  runtimes?: "all" | RuntimeId[];
  specEngines?: "all" | SpecEngineId[];
  factory?: FactoryMode;
  factoryRunner?: FactoryRunnerSelection;
  pruneUnselected?: boolean;
}

export interface ResolvedStack {
  runtimes: RuntimeAdapterSpec[];
  specEngines: SpecEngineId[];
  factory: FactoryMode;
  factoryRunners: FactoryRunnerId[];
  pruneUnselected: boolean;
}

export interface CompileResult {
  ok: boolean;
  checkOnly: boolean;
  totalFiles: number;
  selectedRuntimes: RuntimeId[];
  selectedSpecEngines: SpecEngineId[];
  selectedFactory: FactoryMode;
  selectedFactoryRunners: FactoryRunnerId[];
  created: string[];
  updated: string[];
  unchanged: string[];
  pruned: string[];
  drifted: CompileDrift[];
  /** Files that already held the team's content, which was kept alongside ours. */
  joined: string[];
  /** Files skipped because the team has its own version. */
  kept: string[];
  backedUp: string[];
  backupDir?: string;
  /** Framework version that generated the files on disk. */
  compiledWith?: string;
  notices: string[];
  emittedFiles: EmittedFile[];
}

export interface CompileDrift {
  path: string;
  reason: "missing" | "stale" | "obsolete" | "conflict";
}

/** Every coding tool with an adapter in this version. */
export function listRuntimeIds(): string[] {
  return fs
    .readdirSync(path.join(FRAMEWORK_ROOT, "adapters/runtimes"))
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => f.slice(0, -".yaml".length));
}

export function resolveSelectedStack(
  project: LoadedProject,
  override?: StackSelectionOverride,
): ResolvedStack {
  const runtimeSelection = override?.runtimes ?? project.config.stack?.runtimes ?? "all";
  const engineSelection = override?.specEngines ?? project.config.stack?.spec_engines ?? "all";
  const factory = override?.factory ?? project.config.stack?.factory ?? "none";
  const runnerSelection = override?.factoryRunner ?? project.config.factory?.runner ?? "local";
  const pruneUnselected = override?.pruneUnselected ?? project.config.stack?.prune_unselected ?? true;

  if (!KNOWN_FACTORY_MODES.includes(factory)) {
    throw new Error(`Unknown factory mode '${factory}'. Supported: ${KNOWN_FACTORY_MODES.join(", ")}`);
  }

  let factoryRunners: FactoryRunnerId[];
  if (runnerSelection === "all") {
    factoryRunners = [...KNOWN_FACTORY_RUNNERS];
  } else if (typeof runnerSelection === "string") {
    if (!KNOWN_FACTORY_RUNNERS.includes(runnerSelection as FactoryRunnerId)) {
      throw new Error(
        `Unknown factory runner '${runnerSelection}'. Supported: ${KNOWN_FACTORY_RUNNERS.join(", ")}, all`,
      );
    }
    factoryRunners = [runnerSelection as FactoryRunnerId];
  } else {
    factoryRunners = [];
    for (const id of runnerSelection) {
      if (!KNOWN_FACTORY_RUNNERS.includes(id)) {
        throw new Error(`Unknown factory runner '${id}'. Supported: ${KNOWN_FACTORY_RUNNERS.join(", ")}, all`);
      }
      if (!factoryRunners.includes(id)) factoryRunners.push(id);
    }
    if (factoryRunners.length === 0) factoryRunners = ["local"];
  }

  let runtimes: RuntimeAdapterSpec[];
  if (runtimeSelection === "all") {
    runtimes = project.runtimeAdapters;
  } else {
    const available = new Map(project.runtimeAdapters.map((r) => [r.id, r]));
    runtimes = [];
    for (const id of runtimeSelection) {
      const found = available.get(id);
      if (!found) {
        throw new Error(
          `Unknown or disabled runtime '${id}'. Enabled in .sdd/config.yaml: ${[...available.keys()].join(", ") || "none"}. SDD Forge supports: ${listRuntimeIds().join(", ")}.`,
        );
      }
      runtimes.push(found);
    }
  }

  let specEngines: SpecEngineId[];
  if (engineSelection === "all") {
    specEngines = [
      ...new Set<SpecEngineId>([
        project.config.adapters.spec_engine.id,
        ...(project.config.adapters.spec_engine.emit_also ?? []),
      ]),
    ];
  } else {
    specEngines = [];
    for (const id of engineSelection) {
      if (!KNOWN_SPEC_ENGINES.includes(id)) {
        throw new Error(`Unknown spec engine '${id}'. Supported: ${KNOWN_SPEC_ENGINES.join(", ")}`);
      }
      if (!specEngines.includes(id)) specEngines.push(id);
    }
  }

  return { runtimes, specEngines, factory, factoryRunners, pruneUnselected };
}

function buildMcpEmittedFiles(project: LoadedProject, selectedRuntimes: RuntimeAdapterSpec[]): EmittedFile[] {
  const mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> = {};

  // 1. Discover any `kind: "mcp"` capabilities declared in .sdd/tools.yaml
  const toolsPath = path.join(project.rootDir, ".sdd/tools.yaml");
  if (fs.existsSync(toolsPath)) {
    try {
      const parsed = Bun.YAML.parse(fs.readFileSync(toolsPath, "utf8")) as {
        capabilities?: Record<
          string,
          {
            kind?: string;
            server_name?: string;
            command?: string;
            args?: string[];
            env?: Record<string, string>;
          }
        >;
      };
      for (const [capKey, cap] of Object.entries(parsed?.capabilities ?? {})) {
        if (cap?.kind !== "mcp" || !cap.command) continue;
        const name = cap.server_name ?? capKey;
        const parts = Array.isArray(cap.args) ? cap.args : [];
        if (parts.length === 0 && cap.command.includes(" ")) {
          const split = cap.command.trim().split(/\s+/);
          mcpServers[name] = {
            command: split[0],
            args: split.slice(1),
            ...(cap.env ? { env: cap.env } : {}),
          };
        } else {
          mcpServers[name] = {
            command: cap.command,
            args: parts,
            ...(cap.env ? { env: cap.env } : {}),
          };
        }
      }
    } catch {
      // Ignore malformed tools.yaml
    }
  }

  // 2. Include Git/PR MCP server when factory.vcs.transport === "mcp"
  const vcs = project.config.factory?.vcs;
  if (vcs && vcs.provider !== "disabled" && vcs.transport === "mcp") {
    const serverName = vcs.mcp_server ?? "sdd_git_pr";
    if (!mcpServers[serverName]) {
      mcpServers[serverName] =
        vcs.mcp_command && vcs.mcp_command.length > 0
          ? { command: vcs.mcp_command[0], args: vcs.mcp_command.slice(1) }
          : mcpServerCommand(project.rootDir, "git-pr");
    }
  }

  // 3. Include pluggable Context Graph MCP server deterministically from config (host PATH never causes compile drift)
  const graphProvider = resolveEffectiveGraphProvider(project.rootDir, project.config.context_graph, { deterministic: true });
  if (graphProvider && !mcpServers[graphProvider.mcpServerName]) {
    mcpServers[graphProvider.mcpServerName] = {
      command: graphProvider.mcpCommand,
      args: graphProvider.mcpArgs,
    };
  }

  // 4. Include opt-in File-Backed DeLM Shared Context Board MCP server when explicitly enabled (IMP-016)
  const boardCfg = project.config.factory?.context_board;
  if (boardCfg?.enabled && boardCfg.mcp && !mcpServers.sdd_context_board) {
    mcpServers.sdd_context_board = mcpServerCommand(project.rootDir, "context-board");
  }

  const readsGeminiMd = selectedRuntimes.some((r) => r.discovery.instruction_file === "GEMINI.md");
  const toolConfigs = selectedRuntimes.flatMap((r): EmittedFile[] => {
    const { mcp_config: relativePath, settings } = r.discovery;
    if (!relativePath) return [];
    const content = {
      // With Antigravity in the stack, GEMINI.md already holds the same instructions
      ...(settings && !readsGeminiMd ? settings : {}),
      ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
    };
    if (Object.keys(content).length === 0) return [];
    return [{ relativePath, owner: `runtime:${r.id}`, content: `${JSON.stringify(content, null, 2)}\n` }];
  });
  if (Object.keys(mcpServers).length === 0) {
    return toolConfigs;
  }

  const mcpJson = `${JSON.stringify({ mcpServers }, null, 2)}\n`;
  const out: EmittedFile[] = [
    ...toolConfigs,
    {
      relativePath: ".mcp.json",
      owner: "sdd:mcp",
      content: mcpJson,
    },
  ];
  if (selectedRuntimes.some((r) => r.id === "antigravity")) {
    out.push({
      relativePath: ".agent/plugins/sdd/mcp_config.json",
      owner: "runtime:antigravity",
      content: mcpJson,
    });
  }
  return out;
}

/**
 * Copies the checklists, templates and references our instructions point to into the project. An installed framework
 * lives outside the repository, where agents, teammates' clones and sandboxes cannot read it.
 */
function buildFrameworkResources(project: LoadedProject, runtimes: RuntimeAdapterSpec[]): EmittedFile[] {
  const skillsDir = runtimes[0]?.discovery.skills_dir ?? ".agents/skills";
  const files: EmittedFile[] = [];
  const add = (relativePath: string, source: string) =>
    files.push({ relativePath, content: toInstalledText(fs.readFileSync(source, "utf8"), skillsDir), owner: "sdd:resources" });

  for (const pack of project.config.domain_packs ?? []) {
    if (pack.enabled === false || !isFrameworkRef(pack.path)) continue;
    const packDir = path.dirname(resolveConfiguredPath(project.rootDir, pack.path));
    add(`.sdd/packs/${pack.id}/pack.yaml`, path.join(packDir, "pack.yaml"));
    for (const dir of ["checklists", "templates"]) {
      const sourceDir = path.join(packDir, dir);
      if (!fs.existsSync(sourceDir)) continue;
      for (const name of fs.readdirSync(sourceDir)) add(`.sdd/packs/${pack.id}/${dir}/${name}`, path.join(sourceDir, name));
    }
  }
  // Built-in review lenses apply whether or not the pack that owns their checklist is active
  const present = new Set(files.map((f) => f.relativePath));
  for (const checklist of new Set(BUILTIN_SPECIALIST_LENSES.flatMap((lens) => lens.checklists ?? []))) {
    const target = toProjectResources(checklist);
    if (target.startsWith(".sdd/packs/") && !present.has(target)) add(target, path.join(FRAMEWORK_ROOT, checklist));
  }
  for (const file of project.upstreamSources.flatMap((s) => s.files)) {
    // pstack-worker.md is already part of every generated worker.md
    if (!file.targetPath.startsWith("references/") || file.targetPath.endsWith("pstack-worker.md")) continue;
    add(`.sdd/${file.targetPath}`, file.fullPath);
  }
  return files;
}

/**
 * Every initiative keeps its documents, whichever one a command is about: they are all part of the repository, and the
 * result must not depend on the branch. One without documents (new, or archived by its spec engine) is left without.
 */
function otherInitiatives(project: LoadedProject): LoadedProject[] {
  return listInitiatives(project.rootDir)
    .filter((i) => i.contextPath !== project.contextPath && i.changeTier !== "fix")
    .map((i) => loadProject(project.rootDir, i.sharded ? { initiativeId: i.id } : {}));
}

export function buildAllEmittedFiles(
  project: LoadedProject,
  override?: StackSelectionOverride,
): EmittedFile[] {
  const stack = resolveSelectedStack(project, override);
  const includeFactorySkills = stack.factory === "in-session" || stack.factory === "all";
  const emitted: EmittedFile[] = [];

  // Tools that read the same instruction file share it and its skills folder. Codex needs files of its own, so it leads.
  const byInstructionFile = Map.groupBy(stack.runtimes, (r) => r.discovery.instruction_file);
  for (const readers of byInstructionFile.values()) {
    const lead = readers.find((r) => r.id === "codex") ?? readers[0];
    emitted.push(...compileRuntimeAdapter(project, lead, { includeFactorySkills, readers }));
  }

  const others = otherInitiatives(project);
  for (const engineId of stack.specEngines) {
    const files = compileSpecEngine(project, engineId);
    emitted.push(...files);
    const paths = new Set(files.map((f) => f.relativePath));
    for (const other of others) {
      const documents = compileSpecEngine(other, engineId).filter((f) => !paths.has(f.relativePath));
      if (documents.some((f) => fs.existsSync(path.join(project.rootDir, f.relativePath)))) emitted.push(...documents);
    }
  }

  for (const runnerId of stack.factoryRunners) {
    emitted.push(...compileFactoryRunner(project, runnerId));
  }

  emitted.push(...buildMcpEmittedFiles(project, stack.runtimes));
  if (project.usesInstalledFramework) emitted.push(...buildFrameworkResources(project, stack.runtimes));

  // Emit pointer-first `.sdd/inputs-manifest.md` when `inputs/` exists with files
  const inputsInv = collectInputsInventory(project.rootDir);
  if (inputsInv.exists && inputsInv.files.length > 0) {
    emitted.push({
      relativePath: ".sdd/inputs-manifest.md",
      content: project.usesInstalledFramework
        ? toInstalledCommands(renderInputsManifestMarkdown(inputsInv))
        : renderInputsManifestMarkdown(inputsInv),
      owner: "compiler:inputs-manifest",
    });
  }

  const seen = new Map<string, EmittedFile>();
  for (const file of emitted) {
    if (seen.has(file.relativePath)) {
      throw new Error(
        `Adapter collision on output path '${file.relativePath}' between ${seen.get(file.relativePath)!.owner} and ${file.owner}`,
      );
    }
    seen.set(file.relativePath, file);
  }

  return [...seen.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

interface CompileManifest {
  files: string[];
  /** Hash of what we last wrote, per file. Absent in manifests written before file ownership was tracked. */
  hashes: Record<string, string>;
  /** Entries we added to shared JSON files. */
  merged: Record<string, JsonObject>;
  sdd_version?: string;
}

function readPreviousManifest(rootDir: string): CompileManifest {
  const empty: CompileManifest = { files: [], hashes: {}, merged: {} };
  const manifestPath = path.join(rootDir, COMPILE_MANIFEST);
  if (!fs.existsSync(manifestPath)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<CompileManifest>;
    return {
      files: Array.isArray(parsed.files) ? parsed.files : [],
      hashes: parsed.hashes ?? {},
      merged: parsed.merged ?? {},
      sdd_version: parsed.sdd_version,
    };
  } catch {
    return empty;
  }
}

export interface CompileConflict {
  path: string;
  reason: string;
  /** False when even `replaceExisting` must not touch the file. */
  replaceable: boolean;
}

export class CompileConflictError extends Error {
  constructor(readonly conflicts: CompileConflict[]) {
    super(
      [
        "Nothing was written. These files are in the way and cannot be merged safely:",
        ...conflicts.map((c) => `  - ${c.path}: ${c.reason}`),
        ...(conflicts.some((c) => c.replaceable)
          ? [`Move or rename them, or pass --replace-existing to back them up to ${BACKUP_DIR}/ and replace them.`]
          : []),
      ].join("\n"),
    );
    this.name = "CompileConflictError";
  }
}

interface FileAction {
  kind: "create" | "update" | "unchanged" | "kept" | "conflict" | "strip" | "delete";
  path: string;
  content?: string;
  executable?: boolean;
  backup?: boolean;
  /** The file already held someone else's content, which is preserved. */
  joined?: boolean;
  notice?: string;
  conflict?: CompileConflict;
}

/**
 * Decides what to do with every file without touching the disk, so conflicts surface before the first write.
 */
function planFileActions(
  targetDir: string,
  emittedFiles: EmittedFile[],
  prev: CompileManifest,
  opts: { prune: boolean; replaceExisting: boolean },
): { actions: FileAction[]; manifest: CompileManifest } {
  const known = new Set(prev.files);
  const manifest: CompileManifest = { files: [], hashes: {}, merged: {} };
  // Keyed by real path: CLAUDE.md is often a symlink to AGENTS.md, and each edit must build on the other.
  const pending = new Map<string, string>();
  const realPath = (rel: string) => {
    const full = path.join(targetDir, rel);
    return fs.existsSync(full) ? fs.realpathSync(full) : full;
  };
  const read = (rel: string): string | null => {
    const real = realPath(rel);
    const planned = pending.get(real);
    if (planned !== undefined) return planned;
    return fs.existsSync(real) && fs.statSync(real).isFile() ? fs.readFileSync(real, "utf8") : null;
  };
  const isForeign = (rel: string, existing: string, next: string) =>
    existing !== next && !known.has(rel) && !existing.includes(GENERATED_MARK);

  const keptGroups = new Set<string>();
  for (const file of emittedFiles) {
    const group = optionalGroup(file.relativePath);
    const existing = group ? read(file.relativePath) : null;
    if (group && existing !== null && !opts.replaceExisting && isForeign(file.relativePath, existing, file.content)) {
      keptGroups.add(group);
    }
  }

  const planOne = (file: EmittedFile): FileAction => {
    const rel = file.relativePath;
    const conflict = (reason: string, replaceable = true): FileAction => ({
      kind: "conflict",
      path: rel,
      conflict: { path: rel, reason, replaceable },
    });
    const write = (content: string, extra?: Partial<FileAction>): FileAction => ({
      kind: "update",
      path: rel,
      content,
      executable: file.executable,
      ...extra,
    });

    const group = optionalGroup(rel);
    if (group && keptGroups.has(group)) {
      return { kind: "kept", path: rel, notice: `Kept your ${group}; the SDD Forge version was not installed` };
    }
    if (escapesRoot(targetDir, rel)) return conflict("it is a link that leads outside this repository", false);
    const full = path.join(targetDir, rel);
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) return conflict("a directory has this name", false);

    const existing = read(rel);
    const policy = filePolicy(rel);

    if (policy === "markdown-block") {
      const block = renderBlock(rel, file.content);
      const fresh = `${splitFrontmatter(file.content).frontmatter}${block}\n`;
      manifest.hashes[rel] = contentHash(block);
      if (existing === null || existing.trim() === "") return write(fresh, { kind: existing === null ? "create" : "update" });
      const found = findBlock(rel, existing);
      if (found.state === "damaged") {
        return opts.replaceExisting
          ? write(fresh, { backup: true })
          : conflict("its SDD-FORGE:BEGIN/END markers are incomplete or duplicated");
      }
      if (found.state === "found") {
        if (found.block === block) return { kind: "unchanged", path: rel };
        const edited = prev.hashes[rel] !== undefined && prev.hashes[rel] !== contentHash(found.block);
        return write(`${found.before}${block}${found.after}`, { backup: edited });
      }
      // Whole-file output of an older version: no marker, but our banner. Anything beyond it may be someone's edit.
      if (known.has(rel) && prev.hashes[rel] === undefined && existing.includes(GENERATED_MARK)) {
        return write(fresh, { backup: existing !== file.content });
      }
      return write(appendBlock(existing, block), { backup: true, joined: true });
    }

    if (policy === "json-merge") {
      const next = jsonFragment(file.content);
      if (existing === null) {
        manifest.merged[rel] = next;
        return write(formatJson(next), { kind: "create" });
      }
      const current = parseJsonObject(existing);
      if (!current) {
        manifest.merged[rel] = next;
        return opts.replaceExisting
          ? write(formatJson(next), { backup: true })
          : conflict("it is not plain JSON (comments and trailing commas cannot be merged)");
      }
      const result = mergeJsonEntries(rel, current, next, prev.merged[rel] ?? {});
      manifest.merged[rel] = result.added;
      const notice = result.clashes.length > 0 ? `Kept your value in ${rel} for: ${result.clashes.join(", ")}` : undefined;
      if (jsonEqual(result.merged, current)) return { kind: "unchanged", path: rel, notice };
      const firstJoin = !known.has(rel);
      return write(formatJson(result.merged, existing), { backup: firstJoin, joined: firstJoin, notice });
    }

    manifest.hashes[rel] = contentHash(file.content);
    if (existing === null) return write(file.content, { kind: "create" });
    if (existing === file.content) return { kind: "unchanged", path: rel };
    if (isForeign(rel, existing, file.content)) {
      return opts.replaceExisting
        ? write(file.content, { backup: true })
        : conflict("it already exists and was not created by SDD Forge");
    }
    const edited = prev.hashes[rel] !== undefined && prev.hashes[rel] !== contentHash(existing);
    return write(file.content, { backup: edited });
  };

  const actions: FileAction[] = [];
  for (const file of emittedFiles) {
    const action = planOne(file);
    actions.push(action);
    if (action.kind !== "kept") manifest.files.push(file.relativePath);
    if (action.content !== undefined) pending.set(realPath(file.relativePath), action.content);
  }

  const next = new Set(emittedFiles.map((f) => f.relativePath));
  for (const rel of prev.files) {
    if (next.has(rel)) continue;
    if (!opts.prune) {
      manifest.files.push(rel);
      if (prev.hashes[rel]) manifest.hashes[rel] = prev.hashes[rel];
      if (prev.merged[rel]) manifest.merged[rel] = prev.merged[rel];
      continue;
    }
    const action = escapesRoot(targetDir, rel) ? null : planRemoval(rel, read(rel), prev);
    if (!action) continue;
    actions.push(action);
    if (action.content !== undefined) pending.set(realPath(rel), action.content);
  }
  return { actions, manifest };
}

/** Removes our part of a file that is no longer selected, leaving whatever the team wrote. */
function planRemoval(rel: string, existing: string | null, prev: CompileManifest): FileAction | null {
  if (existing === null) return null;
  const policy = filePolicy(rel);
  const remaining = (content: string | null): FileAction =>
    content === null ? { kind: "delete", path: rel } : { kind: "strip", path: rel, content };

  if (policy === "markdown-block") {
    const found = findBlock(rel, existing);
    if (found.state === "found") {
      const edited = prev.hashes[rel] !== undefined && prev.hashes[rel] !== contentHash(found.block);
      return { ...remaining(withoutBlock(found)), backup: edited };
    }
    return existing.includes(GENERATED_MARK) ? { kind: "delete", path: rel, backup: true } : null;
  }
  if (policy === "json-merge") {
    const current = parseJsonObject(existing);
    const added = prev.merged[rel];
    if (!added) return { kind: "delete", path: rel, backup: true };
    if (!current) return null;
    const rest = removeJsonEntries(rel, current, added);
    return remaining(rest ? formatJson(rest, existing) : null);
  }
  const edited = prev.hashes[rel] !== undefined && prev.hashes[rel] !== contentHash(existing);
  return { kind: "delete", path: rel, backup: edited };
}

const DRIFT_REASON: Partial<Record<FileAction["kind"], CompileDrift["reason"]>> = {
  create: "missing",
  update: "stale",
  conflict: "conflict",
  strip: "obsolete",
  delete: "obsolete",
};

/** `project.type` of the framework's own repository. */
const FRAMEWORK_TYPE = "framework";

export function compileProject(options: {
  rootDir: string;
  checkOnly?: boolean;
  /** Plan only: report what would change and write nothing. */
  dryRun?: boolean;
  /** Back up and replace files that would otherwise stop the compile. */
  replaceExisting?: boolean;
  stackOverride?: StackSelectionOverride;
  initiativeId?: string;
  /** Shared with a caller that has to undo its own writes too; the caller then owns the rollback. */
  journal?: FileJournal;
  /** Plan against this directory instead of `rootDir` (onboarding preflight; requires `dryRun`). */
  planAgainstDir?: string;
}): CompileResult {
  const checkOnly = Boolean(options.checkOnly);
  const project = loadProject(options.rootDir, { initiativeId: options.initiativeId });
  const stack = resolveSelectedStack(project, options.stackOverride);
  // The instructions at the top of our own repository are written by hand, and the write guard there by `bun run guard`
  const isFrameworkItself = project.config.project.type === FRAMEWORK_TYPE;
  const emittedFiles = isFrameworkItself ? [] : buildAllEmittedFiles(project, options.stackOverride);
  const targetDir = path.resolve(options.planAgainstDir ?? project.rootDir);

  const previous = readPreviousManifest(targetDir);
  const { actions, manifest } = planFileActions(targetDir, emittedFiles, previous, {
    prune: stack.pruneUnselected,
    replaceExisting: Boolean(options.replaceExisting),
  });
  const pathsOf = (...kinds: FileAction["kind"][]) => actions.filter((a) => kinds.includes(a.kind)).map((a) => a.path);
  const conflicts = actions.flatMap((a) => (a.conflict ? [a.conflict] : []));
  if (conflicts.length > 0 && !checkOnly) throw new CompileConflictError(conflicts);

  const codexHook = actions.find((a) => a.path === ".codex/hooks.json" && (a.kind === "create" || a.kind === "update"));
  const codexApproval = codexHook
    ? ["Codex: start it here, trust the project and approve the write guard in /hooks. Until then it is off, and each teammate has to do it too."]
    : [];
  const result: CompileResult = {
    ok: true,
    checkOnly,
    totalFiles: emittedFiles.length,
    selectedRuntimes: stack.runtimes.map((r) => r.id),
    selectedSpecEngines: stack.specEngines,
    selectedFactory: stack.factory,
    selectedFactoryRunners: stack.factoryRunners,
    created: [],
    updated: [],
    unchanged: pathsOf("unchanged"),
    pruned: [],
    drifted: [],
    joined: actions.filter((a) => a.joined).map((a) => a.path),
    kept: pathsOf("kept"),
    backedUp: actions.filter((a) => a.backup).map((a) => a.path),
    compiledWith: previous.sdd_version,
    notices: [...new Set(actions.flatMap((a) => (a.notice ? [a.notice] : []))), ...codexApproval],
    emittedFiles,
  };

  if (checkOnly) {
    result.drifted = actions.flatMap((a) => {
      const reason = DRIFT_REASON[a.kind];
      return reason ? [{ path: a.path, reason }] : [];
    });
    result.ok = result.drifted.length === 0;
    return result;
  }

  result.created = pathsOf("create");
  result.updated = pathsOf("update");
  result.pruned = pathsOf("strip", "delete");
  if (isFrameworkItself) result.notices.push("Nothing to compile: the instructions of the framework itself are written by hand, and its write guard comes from `bun run guard`.");
  if (options.dryRun || isFrameworkItself) return result;

  const journal = options.journal ?? new FileJournal(targetDir);
  try {
    for (const action of actions) {
      if (action.kind === "delete") {
        journal.remove(action.path, { backup: action.backup });
      } else if (action.content !== undefined) {
        journal.write(action.path, action.content, { executable: action.executable, backup: action.backup });
      }
    }
    // Persist compile manifest so future stack switches can cleanly remove exactly what we added
    journal.write(
      COMPILE_MANIFEST,
      `${JSON.stringify(
        {
          sdd_version: frameworkVersion(),
          runtimes: result.selectedRuntimes,
          spec_engines: stack.specEngines,
          factory: stack.factory,
          factory_runners: stack.factoryRunners,
          ...manifest,
        },
        null,
        2,
      )}\n`,
    );
  } catch (err) {
    if (!options.journal) journal.rollback();
    throw err;
  }
  if (result.backedUp.length > 0) result.backupDir = journal.backupDir;
  return result;
}

/**
 * Updates `.sdd/config.yaml#stack` (and optional `factory.runner`) and immediately compiles (pruning deselected adapters).
 */
export function setProjectStack(options: {
  rootDir: string;
  runtimes?: "all" | RuntimeId[];
  specEngines?: "all" | SpecEngineId[];
  factory?: FactoryMode;
  factoryRunner?: FactoryRunnerSelection;
  contextGraph?: ContextGraphProviderId;
  /** Domain packs to have active; the others are switched off. */
  packs?: string[];
  pruneUnselected?: boolean;
  replaceExisting?: boolean;
}): CompileResult {
  const resolvedRoot = path.resolve(options.rootDir);
  const cfgRel = ".sdd/config.yaml";
  const cfgRaw = fs.readFileSync(path.join(resolvedRoot, cfgRel), "utf8");
  const cfg = Bun.YAML.parse(cfgRaw) as Record<string, any>;

  const nextStack = {
    runtimes: options.runtimes ?? cfg.stack?.runtimes ?? "all",
    spec_engines: options.specEngines ?? cfg.stack?.spec_engines ?? "all",
    factory: options.factory ?? cfg.stack?.factory ?? "none",
    prune_unselected: options.pruneUnselected ?? cfg.stack?.prune_unselected ?? true,
  };
  cfg.stack = nextStack;

  if (options.factoryRunner !== undefined) {
    cfg.factory = cfg.factory ?? {};
    cfg.factory.runner = options.factoryRunner;
  }
  if (options.contextGraph !== undefined) {
    const validGraphProviders: ContextGraphProviderId[] = ["none", "codegraph", "graphify", "builtin"];
    if (!validGraphProviders.includes(options.contextGraph)) {
      throw new Error(`Unknown context graph provider '${options.contextGraph}'. Supported: ${validGraphProviders.join(", ")}`);
    }
    cfg.context_graph = {
      scope: "data-product",
      auto_refresh: true,
      fallback_to_builtin: true,
      ...(cfg.context_graph ?? {}),
      provider: options.contextGraph,
    };
  }

  // Same form as the paths already in this config: relative inside our monorepo, `@sdd/...` elsewhere
  const toFramework = (subPath: string): string => {
    const known = String(cfg.adapters?.runtimes?.[0]?.adapter_spec ?? "");
    return isInsideFramework(resolvedRoot) && !isFrameworkRef(known)
      ? path.relative(resolvedRoot, path.join(FRAMEWORK_ROOT, subPath)).replaceAll(path.sep, "/")
      : frameworkRef(subPath);
  };
  const isShipped = (id: string, subPath: string) => /^[\w-]+$/.test(id) && fs.existsSync(path.join(FRAMEWORK_ROOT, subPath));
  for (const id of Array.isArray(options.runtimes) ? options.runtimes : []) {
    const listed = cfg.adapters.runtimes.find((r: { id: string }) => r.id === id);
    if (listed) listed.enabled = true;
    else if (isShipped(id, `adapters/runtimes/${id}.yaml`)) {
      cfg.adapters.runtimes.push({ id, enabled: true, adapter_spec: toFramework(`adapters/runtimes/${id}.yaml`) });
    }
  }
  if (options.packs) {
    cfg.domain_packs = cfg.domain_packs ?? [];
    for (const pack of cfg.domain_packs) pack.enabled = options.packs.includes(pack.id);
    for (const id of options.packs) {
      if (cfg.domain_packs.some((p: { id: string }) => p.id === id)) continue;
      if (!isShipped(id, `skills/packs/${id}/pack.yaml`)) throw new Error(`Unknown domain pack '${id}'.`);
      cfg.domain_packs.push({ id, path: toFramework(`skills/packs/${id}/pack.yaml`), enabled: true });
    }
    // The first data pack switches the checks for data code on, the last one off
    const checks = [["etl", ["data-engineering", "open-data-product"]], ["ai", ["ai-data-product"]]] as const;
    for (const [check, packIds] of checks) {
      if (cfg.quality_checks?.[check]) cfg.quality_checks[check].enabled = packIds.some((id) => options.packs!.includes(id));
    }
  }

  const journal = new FileJournal(resolvedRoot);
  try {
    // Rewriting YAML drops comments, so keep a copy when the file has any.
    const hasComments = /^\s*#/m.test(cfgRaw);
    journal.write(cfgRel, Bun.YAML.stringify(cfg, null, 2), { backup: hasComments });
    const result = compileProject({ rootDir: resolvedRoot, replaceExisting: options.replaceExisting, journal });
    return hasComments
      ? { ...result, backedUp: [cfgRel, ...result.backedUp], backupDir: journal.backupDir }
      : result;
  } catch (err) {
    journal.rollback();
    throw err;
  }
}

export function syncProject(options: { rootDir: string; engineId?: SpecEngineId; initiativeId?: string }): {
  engineId: SpecEngineId;
  tasksPath: string;
  updatedTaskIds: string[];
  doneCount: number;
  readyCount: number;
} {
  const project = loadProject(options.rootDir, { initiativeId: options.initiativeId });
  const engineId = options.engineId ?? project.config.adapters.spec_engine.id;
  const syncResult = syncTasksFromSpecEngine(project, engineId);

  if (syncResult.updatedTaskIds.length > 0) {
    project.context.stage.updated_at = new Date().toISOString();
    const yamlOut = Bun.YAML.stringify(project.context, null, 2);
    fs.writeFileSync(path.join(project.rootDir, project.contextPath), yamlOut, "utf8");
  }

  return {
    engineId,
    ...syncResult,
  };
}

export function checkProjectHealth(
  rootDir: string,
  options?: { initiativeId?: string },
): {
  ok: boolean;
  dag: ReturnType<typeof computeTaskWaves>;
  effectiveGates: ReturnType<typeof resolveEffectiveGates>;
  compileCheck: CompileResult;
  upstreamCheck: ReturnType<typeof checkUpstreamIntegrity>;
} {
  const project = loadProject(rootDir, { initiativeId: options?.initiativeId });
  const dag = computeTaskWaves(project.context.tasks ?? []);
  const effectiveGates = resolveEffectiveGates(project.config, project.context, project.activePacks);
  // A small fix has no projections of its own
  const initiativeId = project.context.initiative.change_tier === "fix" ? undefined : options?.initiativeId;
  const compileCheck = compileProject({ rootDir, checkOnly: true, initiativeId });
  const upstreamCheck = checkUpstreamIntegrity(rootDir);

  return {
    ok: dag.valid && compileCheck.ok && upstreamCheck.ok,
    dag,
    effectiveGates,
    compileCheck,
    upstreamCheck,
  };
}
