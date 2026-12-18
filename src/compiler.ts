import fs from "node:fs";
import path from "node:path";
import { compileFactoryRunner } from "./adapters/factory-runners.ts";
import { compileRuntimeAdapter } from "./adapters/runtimes.ts";
import { compileSpecEngine, syncTasksFromSpecEngine } from "./adapters/spec-engines.ts";
import { resolveEffectiveGraphProvider } from "./context-graph.ts";
import { collectInputsInventory, renderInputsManifestMarkdown } from "./inputs-manifest.ts";
import { computeTaskWaves, loadProject, resolveEffectiveGates } from "./loader.ts";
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

const MANIFEST_REL_PATH = ".sdd/.compile-manifest.json";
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
  drifted: Array<{ path: string; reason: "missing" | "stale" | "obsolete" }>;
  emittedFiles: EmittedFile[];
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
          `Unknown or disabled runtime '${id}'. Available runtimes in .sdd/config.yaml: ${[...available.keys()].join(", ")}`,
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
      const cmdArr =
        vcs.mcp_command && vcs.mcp_command.length > 0
          ? vcs.mcp_command
          : ["bun", path.relative(project.rootDir, path.resolve(import.meta.dir, "../scripts/mcp/git-pr-mcp.ts"))];
      mcpServers[serverName] = {
        command: cmdArr[0],
        args: cmdArr.slice(1),
      };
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
    mcpServers.sdd_context_board = {
      command: "bun",
      args: [path.relative(project.rootDir, path.resolve(import.meta.dir, "../scripts/mcp/context-board-mcp.ts"))],
    };
  }

  if (Object.keys(mcpServers).length === 0) {
    return [];
  }

  const mcpJson = `${JSON.stringify({ mcpServers }, null, 2)}\n`;
  const out: EmittedFile[] = [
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

export function buildAllEmittedFiles(
  project: LoadedProject,
  override?: StackSelectionOverride,
): EmittedFile[] {
  const stack = resolveSelectedStack(project, override);
  const includeFactorySkills = stack.factory === "in-session" || stack.factory === "all";
  const emitted: EmittedFile[] = [];

  for (const runtime of stack.runtimes) {
    emitted.push(...compileRuntimeAdapter(project, runtime, { includeFactorySkills }));
  }

  for (const engineId of stack.specEngines) {
    emitted.push(...compileSpecEngine(project, engineId));
  }

  for (const runnerId of stack.factoryRunners) {
    emitted.push(...compileFactoryRunner(project, runnerId));
  }

  emitted.push(...buildMcpEmittedFiles(project, stack.runtimes));

  // Emit pointer-first `.sdd/inputs-manifest.md` when `inputs/` exists with files
  const inputsInv = collectInputsInventory(project.rootDir);
  if (inputsInv.exists && inputsInv.files.length > 0) {
    emitted.push({
      relativePath: ".sdd/inputs-manifest.md",
      content: renderInputsManifestMarkdown(inputsInv),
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

function removeEmptyParentDirs(startDir: string, stopRoot: string) {
  let current = startDir;
  const resolvedStop = path.resolve(stopRoot);
  while (path.resolve(current) !== resolvedStop && path.resolve(current).startsWith(resolvedStop + path.sep)) {
    if (!fs.existsSync(current)) break;
    const entries = fs.readdirSync(current);
    if (entries.length > 0) break;
    fs.rmdirSync(current);
    current = path.dirname(current);
  }
}

function readPreviousManifestFiles(rootDir: string): string[] {
  const manifestPath = path.join(rootDir, MANIFEST_REL_PATH);
  if (!fs.existsSync(manifestPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { files?: string[] };
    return Array.isArray(parsed.files) ? parsed.files : [];
  } catch {
    return [];
  }
}

export function compileProject(options: {
  rootDir: string;
  checkOnly?: boolean;
  stackOverride?: StackSelectionOverride;
  initiativeId?: string;
}): CompileResult {
  const checkOnly = Boolean(options.checkOnly);
  const project = loadProject(options.rootDir, { initiativeId: options.initiativeId });
  const stack = resolveSelectedStack(project, options.stackOverride);
  const emittedFiles = buildAllEmittedFiles(project, options.stackOverride);
  const nextPathSet = new Set(emittedFiles.map((f) => f.relativePath));

  const created: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];
  const pruned: string[] = [];
  const drifted: Array<{ path: string; reason: "missing" | "stale" | "obsolete" }> = [];

  for (const file of emittedFiles) {
    const fullPath = path.join(project.rootDir, file.relativePath);
    if (!fs.existsSync(fullPath)) {
      if (checkOnly) {
        drifted.push({ path: file.relativePath, reason: "missing" });
      } else {
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, file.content, "utf8");
        if (file.executable) fs.chmodSync(fullPath, 0o755);
        created.push(file.relativePath);
      }
      continue;
    }

    const existing = fs.readFileSync(fullPath, "utf8");
    if (existing === file.content) {
      unchanged.push(file.relativePath);
    } else if (checkOnly) {
      drifted.push({ path: file.relativePath, reason: "stale" });
    } else {
      fs.writeFileSync(fullPath, file.content, "utf8");
      if (file.executable) fs.chmodSync(fullPath, 0o755);
      updated.push(file.relativePath);
    }
  }

  // Prune previously generated files from adapters that were deselected in `stack`
  if (stack.pruneUnselected) {
    const prevFiles = readPreviousManifestFiles(project.rootDir);
    for (const prevRel of prevFiles) {
      if (nextPathSet.has(prevRel)) continue;
      const fullPath = path.join(project.rootDir, prevRel);
      if (!fs.existsSync(fullPath)) continue;
      if (checkOnly) {
        drifted.push({ path: prevRel, reason: "obsolete" });
      } else {
        fs.rmSync(fullPath, { force: true });
        removeEmptyParentDirs(path.dirname(fullPath), project.rootDir);
        pruned.push(prevRel);
      }
    }
  }

  // Persist compile manifest so future stack switches can cleanly prune unselected adapters
  if (!checkOnly) {
    const manifestPath = path.join(project.rootDir, MANIFEST_REL_PATH);
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          runtimes: stack.runtimes.map((r) => r.id),
          spec_engines: stack.specEngines,
          factory: stack.factory,
          factory_runners: stack.factoryRunners,
          files: emittedFiles.map((f) => f.relativePath),
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }

  return {
    ok: checkOnly ? drifted.length === 0 : true,
    checkOnly,
    totalFiles: emittedFiles.length,
    selectedRuntimes: stack.runtimes.map((r) => r.id),
    selectedSpecEngines: stack.specEngines,
    selectedFactory: stack.factory,
    selectedFactoryRunners: stack.factoryRunners,
    created,
    updated,
    unchanged,
    pruned,
    drifted,
    emittedFiles,
  };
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
  pruneUnselected?: boolean;
}): CompileResult {
  const resolvedRoot = path.resolve(options.rootDir);
  const cfgPath = path.join(resolvedRoot, ".sdd/config.yaml");
  const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, any>;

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

  // Validate selection before persisting to disk
  const previewProject = loadProject(resolvedRoot);
  previewProject.config.stack = nextStack;
  if (options.factoryRunner !== undefined) {
    previewProject.config.factory = { ...(previewProject.config.factory ?? {}), runner: options.factoryRunner };
  }
  if (options.contextGraph !== undefined) {
    previewProject.config.context_graph = cfg.context_graph;
  }
  resolveSelectedStack(previewProject);

  fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");
  return compileProject({ rootDir: resolvedRoot });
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
  const compileCheck = compileProject({ rootDir, checkOnly: true, initiativeId: options?.initiativeId });
  const upstreamCheck = checkUpstreamIntegrity(rootDir);

  return {
    ok: dag.valid && compileCheck.ok && upstreamCheck.ok,
    dag,
    effectiveGates,
    compileCheck,
    upstreamCheck,
  };
}
