import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { compileProject, setProjectStack } from "../src/compiler.ts";
import { buildBuiltinDataProductGraph, computeImpactRadius, refreshContextGraph } from "../src/context-graph.ts";
import { callMcpToolSync, listMcpToolsSync } from "../src/mcp-client.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
const CONTEXT_GRAPH_MCP_SCRIPT = path.resolve(import.meta.dir, "../scripts/mcp/context-graph-mcp.ts");

function makeRepo(): string {
  const dir = createTempStarterRepo("sdd-graph-");
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "src/orders_mart.ts"),
    `// Implements REQ-01
export function buildOrdersMart() {
  return \`CREATE TABLE IF NOT EXISTS mart_customer_orders_daily (order_id TEXT PRIMARY KEY);
  SELECT o.order_id FROM raw_orders o LEFT JOIN raw_customers c ON c.customer_id = o.customer_id;\`;
}
`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "tests/orders_mart.test.ts"),
    `import { buildOrdersMart } from "../src/orders_mart.ts";
// Tests REQ-01
export const smoke = () => buildOrdersMart();
`,
    "utf8",
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pluggable Data Product Context Graph (codegraph | graphify | builtin) & Setup Prereqs", () => {
  test("builds Data Product graph (files, symbols, SQL tables, REQs) and computes transitive impact radius", () => {
    const tmp = makeRepo();
    const graph = buildBuiltinDataProductGraph(tmp);

    expect(graph.summary.files).toBeGreaterThan(0);
    expect(graph.nodes.some((n) => n.id === "symbol:src/orders_mart.ts#buildOrdersMart")).toBe(true);
    expect(graph.nodes.some((n) => n.id === "table:mart_customer_orders_daily")).toBe(true);
    expect(graph.nodes.some((n) => n.id === "table:raw_orders")).toBe(true);
    expect(graph.edges.some((e) => e.from === "file:src/orders_mart.ts" && e.to === "table:mart_customer_orders_daily" && e.relation === "writes_table")).toBe(true);
    expect(graph.edges.some((e) => e.from === "file:tests/orders_mart.test.ts" && e.to === "file:src/orders_mart.ts" && e.relation === "tests")).toBe(true);

    const impact = computeImpactRadius(graph, "mart_customer_orders_daily", 3);
    expect(impact.startNode?.id).toBe("table:mart_customer_orders_daily");
    expect(impact.impacted.some((i) => i.node.id === "file:src/orders_mart.ts")).toBe(true);
    expect(impact.impacted.some((i) => i.node.id === "file:tests/orders_mart.test.ts")).toBe(true);
  });

  test("context-graph-mcp serves summary, search, neighbors, and impact_radius over real MCP JSON-RPC", () => {
    const tmp = makeRepo();
    buildBuiltinDataProductGraph(tmp);
    const spec = { command: process.execPath, args: [CONTEXT_GRAPH_MCP_SCRIPT, "--root", tmp], cwd: tmp };

    const tools = listMcpToolsSync(spec);
    expect(tools.map((t) => t.name)).toEqual([
      "graph_summary",
      "graph_search",
      "graph_neighbors",
      "graph_impact_radius",
    ]);

    const summary = callMcpToolSync(spec, "graph_summary");
    expect(summary.isError).toBe(false);
    expect((summary.json as { tables: string[] }).tables).toContain("mart_customer_orders_daily");

    const impact = callMcpToolSync(spec, "graph_impact_radius", { node_id: "mart_customer_orders_daily", max_depth: 3 });
    expect(impact.isError).toBe(false);
    expect((impact.json as { impacted_count: number }).impacted_count).toBeGreaterThan(0);
  });

  test("switching context_graph via stack wires .mcp.json and agent instructions (CLAUDE.md, AGENTS.md, worker.md)", () => {
    const tmp = makeRepo();

    // Enable codegraph (auto-falls back to sdd_context_graph MCP if codegraph binary isn't installed)
    const cgRes = setProjectStack({ rootDir: tmp, contextGraph: "codegraph" });
    expect(cgRes.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".mcp.json"))).toBe(true);

    const mcpJson = JSON.parse(fs.readFileSync(path.join(tmp, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    const hasGraphServer = "codegraph" in mcpJson.mcpServers || "sdd_context_graph" in mcpJson.mcpServers;
    expect(hasGraphServer).toBe(true);

    // Every runtime instruction & subagent worker contract points to the connected graph MCP!
    expect(fs.readFileSync(path.join(tmp, "CLAUDE.md"), "utf8")).toContain("Context Graph MCP");
    expect(fs.readFileSync(path.join(tmp, "AGENTS.md"), "utf8")).toContain("Context Graph MCP");
    expect(fs.readFileSync(path.join(tmp, ".claude/worker.md"), "utf8")).toContain("Query the Context Graph First");
    // Codex does not read .mcp.json, so its reviewers used to block on a tool they could not have
    for (const file of ["AGENTS.md", "CLAUDE.md", ".claude/worker.md", ".agents/worker.md"]) {
      expect(fs.readFileSync(path.join(tmp, file), "utf8")).toMatch(/If your session has .*tools.* If not, search the files/);
    }

    // Refresh works cleanly (either external codegraph or builtin fallback)
    const refreshed = refreshContextGraph(tmp, { provider: "codegraph", fallback_to_builtin: true });
    expect(refreshed.ran).toBe(true);

    // Switch to graphify -> compiles cleanly too
    const gfRes = setProjectStack({ rootDir: tmp, contextGraph: "graphify" });
    expect(gfRes.ok).toBe(true);
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);

    // Disable -> cleanly prunes .mcp.json when no other MCP servers exist
    const noneRes = setProjectStack({ rootDir: tmp, contextGraph: "none" });
    expect(noneRes.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".mcp.json"))).toBe(false);
  });

  test("setup-prereqs.ts --check --json reports prerequisite inventory without mutating system", () => {
    const proc = Bun.spawnSync(
      [process.execPath, path.resolve(import.meta.dir, "../scripts/setup-prereqs.ts"), "--check", "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const parsed = JSON.parse(new TextDecoder().decode(proc.stdout)) as {
      results: Array<{ id: string; installed: boolean }>;
    };
    const ids = parsed.results.map((r) => r.id);
    expect(ids).toContain("bun");
    expect(ids).toContain("git");
    expect(ids).toContain("codegraph");
    expect(ids).toContain("graphify");
    expect(parsed.results.find((r) => r.id === "bun")?.installed).toBe(true);
  }, 60_000);
});
