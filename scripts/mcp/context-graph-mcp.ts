#!/usr/bin/env bun
/**
 * Zero-dependency Read-Only Data Product Context Graph MCP Server (JSON-RPC 2.0 over stdio).
 *
 * Used directly when `context_graph.provider: "builtin"` OR automatically as a zero-setup fallback
 * when `codegraph` / `graphify` CLI is not installed on the current machine.
 *
 * Exposes 4 strictly read-only tools:
 *   - graph_summary()
 *   - graph_search({ query, kind? })
 *   - graph_neighbors({ node_id, direction? })
 *   - graph_impact_radius({ node_id, max_depth? })
 */
import fs from "node:fs";
import path from "node:path";
import {
  buildBuiltinDataProductGraph,
  computeImpactRadius,
  type BuiltinContextGraph,
} from "../../src/context-graph.ts";

function resolveRootDir(): string {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && args[i + 1]) {
      return path.resolve(process.cwd(), args[i + 1]);
    }
  }
  return process.cwd();
}

function loadOrBuildGraph(rootDir: string): BuiltinContextGraph {
  const graphPath = path.join(rootDir, ".sdd/graph/context-graph.json");
  if (fs.existsSync(graphPath)) {
    try {
      return JSON.parse(fs.readFileSync(graphPath, "utf8")) as BuiltinContextGraph;
    } catch {
      // Rebuild if corrupted
    }
  }
  return buildBuiltinDataProductGraph(rootDir);
}

const TOOLS = [
  {
    name: "graph_summary",
    description:
      "Return a concise architectural summary of the Data Product knowledge graph (files, exported symbols, SQL tables, REQ-* specs, ODPS/ODCS contracts, ADRs, and edges).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "graph_search",
    description: "Search nodes in the Data Product context graph by substring and optional kind (file|symbol|table|requirement|contract|adr).",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        kind: { type: "string", enum: ["file", "symbol", "table", "requirement", "contract", "adr"] },
      },
    },
  },
  {
    name: "graph_neighbors",
    description: "Return direct upstream and/or downstream edges connected to a node ID or label.",
    inputSchema: {
      type: "object",
      required: ["node_id"],
      properties: {
        node_id: { type: "string" },
        direction: { type: "string", enum: ["both", "outgoing", "incoming"] },
      },
    },
  },
  {
    name: "graph_impact_radius",
    description:
      "Compute the transitive blast radius (all connected files, SQL tables, tests, contracts, and REQ-* specs) for changing a given node.",
    inputSchema: {
      type: "object",
      required: ["node_id"],
      properties: {
        node_id: { type: "string" },
        max_depth: { type: "number" },
      },
    },
  },
];

function handleToolCall(name: string, args: Record<string, unknown>) {
  const rootDir = resolveRootDir();
  const graph = loadOrBuildGraph(rootDir);

  if (name === "graph_summary") {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              generated_at: graph.generated_at,
              summary: graph.summary,
              tables: graph.nodes.filter((n) => n.kind === "table").map((n) => n.label),
              requirements: graph.nodes.filter((n) => n.kind === "requirement").map((n) => n.label),
              contracts: graph.nodes.filter((n) => n.kind === "contract").map((n) => n.label),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (name === "graph_search") {
    const q = String(args.query ?? "").toLowerCase();
    const kind = typeof args.kind === "string" ? args.kind : undefined;
    const matches = graph.nodes
      .filter((n) => (!kind || n.kind === kind) && (n.id.toLowerCase().includes(q) || n.label.toLowerCase().includes(q)))
      .slice(0, 40);
    return {
      content: [{ type: "text", text: JSON.stringify({ count: matches.length, matches }, null, 2) }],
    };
  }

  if (name === "graph_neighbors") {
    const nodeId = String(args.node_id ?? "");
    const dir = String(args.direction ?? "both");
    const target =
      graph.nodes.find((n) => n.id === nodeId) ??
      graph.nodes.find((n) => n.label.toLowerCase() === nodeId.toLowerCase()) ??
      graph.nodes.find((n) => n.id.toLowerCase().includes(nodeId.toLowerCase()));
    if (!target) {
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `Node '${nodeId}' not found` }) }] };
    }
    const outgoing = dir === "incoming" ? [] : graph.edges.filter((e) => e.from === target.id);
    const incoming = dir === "outgoing" ? [] : graph.edges.filter((e) => e.to === target.id);
    return {
      content: [{ type: "text", text: JSON.stringify({ node: target, outgoing, incoming }, null, 2) }],
    };
  }

  if (name === "graph_impact_radius") {
    const nodeId = String(args.node_id ?? "");
    const maxDepth = typeof args.max_depth === "number" ? Math.min(6, Math.max(1, args.max_depth)) : 3;
    const res = computeImpactRadius(graph, nodeId, maxDepth);
    if (!res.startNode) {
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `Node '${nodeId}' not found` }) }] };
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              start: res.startNode,
              impacted_count: res.impacted.length,
              impacted: res.impacted.slice(0, 60),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool '${name}'` }) }] };
}

function writeJsonRpc(msg: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handleLine(rawLine: string) {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  let req: { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (req.method === "initialize") {
    writeJsonRpc({
      jsonrpc: "2.0",
      id: req.id ?? null,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "sdd-context-graph-mcp", version: "0.1.0" },
      },
    });
  } else if (req.method === "notifications/initialized") {
    // Notification
  } else if (req.method === "ping") {
    writeJsonRpc({ jsonrpc: "2.0", id: req.id ?? null, result: {} });
  } else if (req.method === "tools/list") {
    writeJsonRpc({ jsonrpc: "2.0", id: req.id ?? null, result: { tools: TOOLS } });
  } else if (req.method === "tools/call") {
    const params = req.params ?? {};
    const result = handleToolCall(String(params.name ?? ""), (params.arguments ?? {}) as Record<string, unknown>);
    writeJsonRpc({ jsonrpc: "2.0", id: req.id ?? null, result });
  } else if (req.id !== undefined) {
    writeJsonRpc({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  }
}

const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx: number;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    handleLine(line);
  }
}
if (buf.trim()) handleLine(buf);
