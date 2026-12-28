import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mcpServerCommand } from "./framework.ts";
import { isContainedRun } from "./sandbox/host-guard.ts";
import { runCommand } from "./run-command.ts";
import { RUNTIME_VALUE, textsInCode } from "./strings-in-code.ts";
import type { ContextGraphConfig, ContextGraphProviderId } from "./types.ts";

export interface GraphNode {
  id: string;
  kind: "file" | "symbol" | "table" | "requirement" | "contract" | "adr";
  label: string;
  file?: string;
  meta?: Record<string, string | number | boolean>;
}

export interface GraphEdge {
  from: string;
  to: string;
  relation:
    | "imports"
    | "defines"
    | "reads_table"
    | "writes_table"
    | "implements_req"
    | "references_contract"
    | "tests";
}

export interface BuiltinContextGraph {
  version: string;
  generated_at: string;
  root_dir: string;
  provider: ContextGraphProviderId;
  nodes: GraphNode[];
  edges: GraphEdge[];
  summary: {
    files: number;
    symbols: number;
    tables: number;
    requirements: number;
    contracts: number;
    adrs: number;
    edges: number;
  };
}

export interface ResolvedContextGraphProvider {
  configured: ContextGraphProviderId;
  effective: Exclude<ContextGraphProviderId, "none">;
  fallbackUsed: boolean;
  fallbackReason?: string;
  mcpServerName: string;
  mcpCommand: string;
  mcpArgs: string[];
}

function commandExists(bin: string): boolean {
  const proc = Bun.spawnSync(["which", bin], { stdout: "ignore", stderr: "ignore" });
  return proc.exitCode === 0;
}

function pythonModuleExists(mod: string): boolean {
  const proc = Bun.spawnSync(["python3", "-c", `import ${mod}`], { stdout: "ignore", stderr: "ignore" });
  return proc.exitCode === 0;
}

/**
 * Resolves which context graph provider will actually run on this machine,
 * supporting `codegraph` (default), `graphify`, and zero-dep `builtin` fallback.
 */
export function resolveEffectiveGraphProvider(
  rootDir: string,
  config?: ContextGraphConfig,
  options?: { deterministic?: boolean },
): ResolvedContextGraphProvider | null {
  if (!config || config.provider === "none") return null;
  const fallbackAllowed = config.fallback_to_builtin !== false;
  const deterministic = Boolean(options?.deterministic);

  const builtinServer = mcpServerCommand(rootDir, "context-graph");
  const builtinEntry = (fallbackUsed: boolean, fallbackReason?: string): ResolvedContextGraphProvider => ({
    configured: config.provider,
    effective: "builtin",
    fallbackUsed,
    fallbackReason,
    mcpServerName: "sdd_context_graph",
    mcpCommand: builtinServer.command,
    mcpArgs: [...builtinServer.args, "--root", "."],
  });

  if (config.provider === "builtin") {
    return builtinEntry(false);
  }

  if (config.mcp_command && config.mcp_command.length > 0) {
    return {
      configured: config.provider,
      effective: config.provider,
      fallbackUsed: false,
      mcpServerName: config.provider,
      mcpCommand: config.mcp_command[0],
      mcpArgs: config.mcp_command.slice(1),
    };
  }

  if (config.provider === "codegraph") {
    if (deterministic || commandExists("codegraph")) {
      return {
        configured: "codegraph",
        effective: "codegraph",
        fallbackUsed: false,
        mcpServerName: "codegraph",
        mcpCommand: "codegraph",
        mcpArgs: ["serve", "--mcp"],
      };
    }
    if (commandExists("cgc")) {
      return {
        configured: "codegraph",
        effective: "codegraph",
        fallbackUsed: false,
        mcpServerName: "codegraph",
        mcpCommand: "cgc",
        mcpArgs: ["mcp", "start"],
      };
    }
    if (fallbackAllowed) {
      return builtinEntry(true, "Neither 'codegraph' nor 'cgc' CLI found on PATH; using zero-dep builtin Data Product graph MCP.");
    }
    return {
      configured: "codegraph",
      effective: "codegraph",
      fallbackUsed: false,
      mcpServerName: "codegraph",
      mcpCommand: "codegraph",
      mcpArgs: ["serve", "--mcp"],
    };
  }

  if (config.provider === "graphify") {
    if (deterministic || commandExists("graphify")) {
      return {
        configured: "graphify",
        effective: "graphify",
        fallbackUsed: false,
        mcpServerName: "graphify",
        mcpCommand: "graphify",
        mcpArgs: ["mcp"],
      };
    }
    if (commandExists("python3") && pythonModuleExists("graphify")) {
      return {
        configured: "graphify",
        effective: "graphify",
        fallbackUsed: false,
        mcpServerName: "graphify",
        mcpCommand: "python3",
        mcpArgs: ["-m", "graphify.mcp_server"],
      };
    }
    if (fallbackAllowed) {
      return builtinEntry(true, "'graphify' CLI/Python module not found; using zero-dep builtin Data Product graph MCP.");
    }
    return {
      configured: "graphify",
      effective: "graphify",
      fallbackUsed: false,
      mcpServerName: "graphify",
      mcpCommand: "python3",
      mcpArgs: ["-m", "graphify.mcp_server"],
    };
  }

  return null;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".claude",
  ".agents",
  ".codex",
  ".claude-plugin",
  ".codex-plugin",
  ".kiro",
  ".specify",
  ".kestra",
  "openspec",
  "specs",
  "reports",
  "data",
  ".demo-baseline",
  ".sdd/audit",
  ".sdd/prs",
  ".sdd/graph",
  "graphify-out",
  ".codegraph",
]);

function walkDataProductFiles(rootDir: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || SKIP_DIRS.has(rel)) continue;
        visit(full);
      } else if (entry.isFile() && /\.(ts|tsx|js|mjs|sql|md|yaml|yml|py)$/i.test(entry.name)) {
        out.push(rel);
      }
    }
  };
  visit(rootDir);
  return out.sort();
}

const SQL_NON_TABLES = new Set([
  "a", "for", "it", "the", "in", "on", "to", "of", "as", "is", "be", "or", "by", "at", "if", "an", "all",
  "not", "and", "set", "new", "end", "use", "run", "any", "select", "values", "table", "sqlite_master",
  "dual", "json_each", "this", "each", "raw",
]);

/** Only scan SQL statements, including queries embedded in code and contract YAML. */
function* sqlStatements(file: string, content: string): Generator<string> {
  const sqlFile = /\.sql$/i.test(file);
  const chunks = sqlFile ? [content] : /\.ya?ml$/i.test(file)
    ? Array.from(content.matchAll(/^([ \t]*)(?:-\s+)?(?:query|sql):[ \t]*(.*(?:\n\1[ \t]+.*)*)/gim), (m) => m[2].replace(/^[|>"'][-+]?/, ""))
    : textsInCode(file, content) ?? [];
  for (const text of chunks) {
    for (const statement of text.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ").split(";")) {
      // Sentence-case messages such as "Delete from basket" are common in application code.
      if (!sqlFile && /^\s*[A-Z][a-z]/.test(statement)) continue;
      if (/^\s*(?:select|with|delete|create|insert|merge|update)\b/i.test(statement)) yield statement;
    }
  }
}

const compareIds = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Read only the supplied checkout. No provider lookup, cache, host paths or clock. */
export function collectBuiltinContextGraph(rootDir: string): BuiltinContextGraph {
  const resolvedRoot = path.resolve(rootDir);
  const files = walkDataProductFiles(resolvedRoot);
  const nodeMap = new Map<string, GraphNode>();
  const edgeSet = new Set<string>();
  const edges: GraphEdge[] = [];

  const addNode = (node: GraphNode) => {
    if (!nodeMap.has(node.id)) nodeMap.set(node.id, node);
  };
  const addEdge = (from: string, to: string, relation: GraphEdge["relation"]) => {
    const key = `${from}|${relation}|${to}`;
    if (edgeSet.has(key)) return;
    edgeSet.add(key);
    edges.push({ from, to, relation });
  };

  for (const rel of files) {
    const full = path.join(resolvedRoot, rel);
    let content = "";
    try {
      content = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }

    const fileNodeId = `file:${rel}`;
    const isTest = /(?:^|\/)(?:tests?\/|.*\.(?:test|spec)\.[tj]s$)/.test(rel);
    addNode({ id: fileNodeId, kind: "file", label: rel, file: rel, meta: { is_test: isTest } });

    // ADRs
    if (rel.startsWith(".sdd/adr/") && rel.endsWith(".md")) {
      const adrId = `adr:${path.basename(rel, ".md")}`;
      addNode({ id: adrId, kind: "adr", label: path.basename(rel, ".md"), file: rel });
      addEdge(fileNodeId, adrId, "defines");
    }

    // ODPS / ODCS contracts
    if (rel === "odps.yaml" || rel.endsWith(".odcs.yaml") || rel.includes("contracts/")) {
      const contractId = `contract:${rel}`;
      addNode({ id: contractId, kind: "contract", label: path.basename(rel), file: rel });
      addEdge(fileNodeId, contractId, "defines");
      for (const m of content.matchAll(/contracts\/[^\s"'`]+/g)) {
        const target = `contract:${m[0]}`;
        addNode({ id: target, kind: "contract", label: path.basename(m[0]), file: m[0] });
        addEdge(contractId, target, "references_contract");
      }
    }

    // REQ-* requirements (defined in spec.md, referenced in code/tests/tasks)
    const isSpecFile = rel.endsWith("/spec.md") || rel === "spec.md";
    for (const m of content.matchAll(/\b(REQ-[A-Z0-9-]+)\b/g)) {
      const reqId = `req:${m[1]}`;
      addNode({ id: reqId, kind: "requirement", label: m[1], file: isSpecFile ? rel : undefined });
      if (isSpecFile) {
        addEdge(fileNodeId, reqId, "defines");
      } else {
        addEdge(fileNodeId, reqId, isTest ? "tests" : "implements_req");
      }
    }

    // TS / JS imports & exported symbols
    if (/\.(ts|tsx|js|mjs)$/i.test(rel)) {
      for (const m of content.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
        const targetRel = path.normalize(path.join(path.dirname(rel), m[1])).replace(/\\/g, "/");
        const targetId = `file:${targetRel}`;
        addNode({ id: targetId, kind: "file", label: targetRel, file: targetRel });
        addEdge(fileNodeId, targetId, isTest ? "tests" : "imports");
      }
      for (const m of content.matchAll(/export\s+(?:async\s+)?(?:function|class|const|interface|type)\s+([A-Za-z0-9_]+)/g)) {
        const symId = `symbol:${rel}#${m[1]}`;
        addNode({ id: symId, kind: "symbol", label: m[1], file: rel });
        addEdge(fileNodeId, symId, "defines");
      }
    }

    for (const sql of sqlStatements(rel, content)) {
      const addTable = (name: string, relation: "reads_table" | "writes_table") => {
        const label = name.toLowerCase();
        if (SQL_NON_TABLES.has(label) || label.includes(RUNTIME_VALUE)) return;
        const id = `table:${label}`;
        addNode({ id, kind: "table", label });
        addEdge(fileNodeId, id, relation);
      };
      for (const m of sql.matchAll(
        /\b(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|INSERT(?:\s+OR\s+REPLACE)?\s+INTO|MERGE\s+INTO|UPDATE(?=\s+\S+\s+SET\b))\s+[`"']?([a-z_][\w.]*)/gi,
      )) addTable(m[1], "writes_table");
      if (/\b(?:SELECT|DELETE)\b/i.test(sql)) {
        for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+[`"']?([a-z_][\w.]*)/gi)) addTable(m[1], "reads_table");
      }
    }
  }

  const nodes = [...nodeMap.values()].sort((a, b) => compareIds(a.id, b.id));
  edges.sort((a, b) => compareIds(a.from, b.from) || compareIds(a.to, b.to) || compareIds(a.relation, b.relation));
  const summary = {
    files: nodes.filter((n) => n.kind === "file").length,
    symbols: nodes.filter((n) => n.kind === "symbol").length,
    tables: nodes.filter((n) => n.kind === "table").length,
    requirements: nodes.filter((n) => n.kind === "requirement").length,
    contracts: nodes.filter((n) => n.kind === "contract").length,
    adrs: nodes.filter((n) => n.kind === "adr").length,
    edges: edges.length,
  };

  return {
    version: "0.1.0",
    generated_at: "",
    root_dir: ".",
    provider: "builtin",
    nodes,
    edges,
    summary,
  };
}

/** Stamp and persist the live graph for MCP consumers. */
export function buildBuiltinDataProductGraph(rootDir: string): BuiltinContextGraph {
  const resolvedRoot = path.resolve(rootDir);
  const graph = collectBuiltinContextGraph(resolvedRoot);
  graph.generated_at = new Date().toISOString();
  graph.root_dir = resolvedRoot;
  const graphDir = path.join(resolvedRoot, ".sdd/graph");
  fs.mkdirSync(graphDir, { recursive: true });
  fs.writeFileSync(path.join(graphDir, "context-graph.json"), `${JSON.stringify(graph, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(graphDir, "summary.md"), formatGraphSummaryMd(graph), "utf8");
  return graph;
}

/** Rank by distinct matching terms, then connectivity. Emit only whole rows, even for tiny byte budgets. */
export function renderRankedContextGraphSummary(
  graph: BuiltinContextGraph, queryText: string, maxUtf8Bytes = 4096,
): { markdown: string; digest: string; includedNodes: number; totalNodes: number } {
  const tokens = (text: string) => new Set(text.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]+/gu));
  const query = tokens(queryText);
  const degree = new Map<string, number>();
  for (const { from, to } of graph.edges) {
    degree.set(from, (degree.get(from) ?? 0) + 1);
    degree.set(to, (degree.get(to) ?? 0) + 1);
  }
  const ranked = graph.nodes.map((node) => {
    let overlap = 0;
    for (const term of tokens(`${node.kind} ${node.label} ${node.file ?? ""}`)) if (query.has(term)) overlap++;
    return { node, overlap, degree: degree.get(node.id) ?? 0 };
  });
  ranked.sort((a, b) => b.overlap - a.overlap || b.degree - a.degree || compareIds(a.node.id, b.node.id));

  const rows: string[] = [];
  let remaining = maxUtf8Bytes;
  for (const { node } of ranked) {
    const location = node.file && node.file !== node.label ? ` in \`${node.file}\`` : "";
    const row = `- ${node.kind} \`${node.label}\`${location}\n`;
    const bytes = Buffer.byteLength(row, "utf8");
    if (bytes > remaining) continue;
    rows.push(row);
    remaining -= bytes;
  }
  const markdown = rows.join("");
  const digest = createHash("sha256").update(markdown).digest("hex");
  return { markdown, digest, includedNodes: rows.length, totalNodes: graph.nodes.length };
}

export function formatGraphSummaryMd(graph: BuiltinContextGraph): string {
  const s = graph.summary;
  const tables = graph.nodes.filter((n) => n.kind === "table").map((n) => `\`${n.label}\``);
  const reqs = graph.nodes.filter((n) => n.kind === "requirement").map((n) => `\`${n.label}\``);
  const contracts = graph.nodes.filter((n) => n.kind === "contract").map((n) => `\`${n.label}\``);
  return `# Data Product Context Graph Summary

- **Generated**: \`${graph.generated_at}\`
- **Counts**: ${s.files} files, ${s.symbols} symbols, ${s.tables} SQL tables, ${s.requirements} REQs, ${s.contracts} contracts, ${s.adrs} ADRs, ${s.edges} edges
- **Tables**: ${tables.join(", ") || "none"}
- **Requirements**: ${reqs.join(", ") || "none"}
- **Contracts**: ${contracts.join(", ") || "none"}
`;
}

export function computeImpactRadius(
  graph: BuiltinContextGraph,
  queryOrNodeId: string,
  maxDepth = 3,
): { startNode: GraphNode | null; impacted: Array<{ node: GraphNode; depth: number; via: string }> } {
  const q = queryOrNodeId.toLowerCase();
  const startNode =
    graph.nodes.find((n) => n.id === queryOrNodeId) ??
    graph.nodes.find((n) => n.id.toLowerCase() === q || n.label.toLowerCase() === q) ??
    graph.nodes.find((n) => n.id.toLowerCase().includes(q) || n.label.toLowerCase().includes(q)) ??
    null;

  if (!startNode) return { startNode: null, impacted: [] };

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const visited = new Set<string>([startNode.id]);
  const queue: Array<{ id: string; depth: number }> = [{ id: startNode.id, depth: 0 }];
  const impacted: Array<{ node: GraphNode; depth: number; via: string }> = [];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.depth >= maxDepth) continue;
    for (const e of graph.edges) {
      let nextId: string | null = null;
      let via = "";
      if (e.from === cur.id) {
        nextId = e.to;
        via = `-> ${e.relation}`;
      } else if (e.to === cur.id) {
        nextId = e.from;
        via = `<- ${e.relation}`;
      }
      if (nextId && !visited.has(nextId)) {
        visited.add(nextId);
        const node = nodeById.get(nextId);
        if (node) {
          impacted.push({ node, depth: cur.depth + 1, via });
          queue.push({ id: nextId, depth: cur.depth + 1 });
        }
      }
    }
  }
  return { startNode, impacted };
}

/**
 * Refreshes the Data Product's configured context graph (external codegraph/graphify when installed,
 * or bundled zero-dep Data Product graph MCP). Never throws on missing external CLI when fallback is enabled.
 */
export function refreshContextGraph(
  rootDir: string,
  config?: ContextGraphConfig,
): {
  ran: boolean;
  configured: ContextGraphProviderId;
  effective: ContextGraphProviderId;
  fallbackUsed: boolean;
  summary?: BuiltinContextGraph["summary"];
  detail: string;
  /** In a contained run no other program looks at the project on this computer, whoever named it. */
  skippedWhenContained?: boolean;
} {
  if (!config || config.provider === "none") {
    return { ran: false, configured: "none", effective: "none", fallbackUsed: false, detail: "Context graph disabled." };
  }

  // Check containment BEFORE provider discovery so external probes (e.g. `python3 -c "import graphify"`) NEVER run on host!
  if (isContainedRun()) {
    if (config.provider === "builtin") {
      const graph = buildBuiltinDataProductGraph(rootDir);
      return {
        ran: true,
        configured: config.provider,
        effective: "builtin",
        fallbackUsed: false,
        summary: graph.summary,
        detail: `Built Data Product graph (${graph.summary.files} files, ${graph.summary.tables} tables, ${graph.summary.edges} edges) in contained mode without external probes.`,
      };
    }
    const detail = `The context graph was not refreshed: '${config.provider}' is a program that would run on this computer, and this run is contained. Refresh it yourself, or set context_graph.provider to builtin.`;
    return { ran: false, configured: config.provider, effective: config.provider, fallbackUsed: false, detail, skippedWhenContained: true };
  }

  const resolved = resolveEffectiveGraphProvider(rootDir, config);
  if (!resolved) {
    return { ran: false, configured: config.provider, effective: "none", fallbackUsed: false, detail: "Context graph disabled." };
  }

  // Always build the lightweight builtin Data Product graph index when builtin or fallback is active
  if (resolved.effective === "builtin") {
    const graph = buildBuiltinDataProductGraph(rootDir);
    return {
      ran: true,
      configured: config.provider,
      effective: "builtin",
      fallbackUsed: resolved.fallbackUsed,
      summary: graph.summary,
      detail: resolved.fallbackUsed
        ? `Built fallback Data Product graph (${graph.summary.files} files, ${graph.summary.tables} tables, ${graph.summary.edges} edges) — ${resolved.fallbackReason}`
        : `Built Data Product graph (${graph.summary.files} files, ${graph.summary.tables} tables, ${graph.summary.edges} edges).`,
    };
  }

  // Run external indexer (codegraph or graphify)
  const hasCodegraphDir = fs.existsSync(path.join(rootDir, ".codegraph"));
  const indexCmd =
    config.index_command && config.index_command.length > 0
      ? config.index_command
      : resolved.effective === "codegraph"
        ? commandExists("codegraph")
          ? ["codegraph", hasCodegraphDir ? "sync" : "init", "."]
          : ["cgc", "index", "."]
        : commandExists("graphify")
          ? ["graphify", "build", "."]
          : ["python3", "-m", "graphify", "build", "."];

  const proc = runCommand(indexCmd, { cwd: rootDir, timeout: 60_000 });
  if (proc.exitCode === 0) {
    return {
      ran: true,
      configured: config.provider,
      effective: resolved.effective,
      fallbackUsed: false,
      detail: `Indexed via ${indexCmd.join(" ")}`,
    };
  }

  if (config.fallback_to_builtin !== false) {
    const graph = buildBuiltinDataProductGraph(rootDir);
    return {
      ran: true,
      configured: config.provider,
      effective: "builtin",
      fallbackUsed: true,
      summary: graph.summary,
      detail: `External '${indexCmd[0]}' failed (exit=${proc.exitCode}); fell back to builtin graph (${graph.summary.files} files, ${graph.summary.edges} edges).`,
    };
  }

  const stderr = new TextDecoder().decode(proc.stderr).trim();
  throw new Error(`Context graph indexer '${indexCmd.join(" ")}' failed: ${stderr || `exit ${proc.exitCode}`}`);
}
