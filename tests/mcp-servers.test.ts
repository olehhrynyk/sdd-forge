import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { compileProject, setProjectStack } from "../src/compiler.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import { createVcsAdapter, readPullRequest } from "../src/factory/vcs/index.ts";
import { loadProject } from "../src/loader.ts";
import { callMcpToolSync, listMcpToolsSync, type McpServerSpec } from "../src/mcp-client.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
const SQLITE_MCP_SCRIPT = path.resolve(import.meta.dir, "../scripts/mcp/sqlite-readonly-mcp.ts");
const GIT_PR_MCP_SCRIPT = path.resolve(import.meta.dir, "../scripts/mcp/git-pr-mcp.ts");

function makeTempDir(prefix: string): string {
  const dir = createTempStarterRepo(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Local Zero-Dependency MCP Servers (SQLite Read-Only + Git/PR VCS)", () => {
  test("sqlite-readonly-mcp lists tables, flags unenforced PK & PII metadata, allows aggregates, and blocks raw PII / writes", () => {
    const tmp = makeTempDir("sdd-sqlite-mcp-");
    const dbPath = path.join(tmp, "warehouse.sqlite");
    const db = new Database(dbPath);
    db.run(`CREATE TABLE raw_customers (customer_id TEXT, customer_email TEXT, customer_phone TEXT, updated_at TEXT)`);
    db.run(`INSERT INTO raw_customers VALUES ('c1', 'alice@example.com', '+1-555-0100', '2026-12-09')`);
    db.run(`INSERT INTO raw_customers VALUES ('c1', 'alice+v2@example.com', '+1-555-0100', '2026-12-10')`);
    db.run(`CREATE TABLE raw_orders (order_id TEXT, customer_id TEXT, gross_cents INT, discount_cents INT)`);
    db.run(`INSERT INTO raw_orders VALUES ('o1', 'c1', 1000, NULL)`);
    db.close();

    const spec: McpServerSpec = {
      command: process.execPath,
      args: [SQLITE_MCP_SCRIPT, "--db", dbPath],
      cwd: tmp,
    };

    // 1. tools/list
    const tools = listMcpToolsSync(spec);
    expect(tools.map((t) => t.name)).toEqual([
      "sqlite_list_tables",
      "sqlite_describe_table",
      "sqlite_read_aggregates",
    ]);

    // 2. sqlite_list_tables
    const listed = callMcpToolSync(spec, "sqlite_list_tables");
    expect(listed.isError).toBe(false);
    const listData = listed.json as {
      raw_pii_captured: boolean;
      tables: Array<{ name: string; row_count: number; has_enforced_pk: boolean; pii_candidates: string[] }>;
    };
    expect(listData.raw_pii_captured).toBe(false);
    const cust = listData.tables.find((t) => t.name === "raw_customers")!;
    expect(cust.row_count).toBe(2);
    expect(cust.has_enforced_pk).toBe(false);
    expect(cust.pii_candidates).toEqual(["customer_email", "customer_phone"]);

    // 3. sqlite_describe_table
    const described = callMcpToolSync(spec, "sqlite_describe_table", { table: "raw_customers" });
    expect(described.isError).toBe(false);
    expect(described.text).not.toContain("alice@example.com");

    // 4. sqlite_read_aggregates allows safe aggregate SQL
    const agg = callMcpToolSync(spec, "sqlite_read_aggregates", {
      sql: "SELECT COUNT(*) AS total, COUNT(DISTINCT customer_id) AS uniq FROM raw_customers",
    });
    expect(agg.isError).toBe(false);
    expect((agg.json as { rows: Array<{ total: number; uniq: number }> }).rows[0]).toEqual({ total: 2, uniq: 1 });

    // 5. Mechanically blocks raw PII projection, SELECT *, and DDL writes
    const rawPii = callMcpToolSync(spec, "sqlite_read_aggregates", {
      sql: "SELECT customer_email FROM raw_customers",
    });
    expect(rawPii.isError).toBe(true);
    expect(rawPii.text).toContain("zero raw PII");

    const starQuery = callMcpToolSync(spec, "sqlite_read_aggregates", {
      sql: "SELECT * FROM raw_customers",
    });
    expect(starQuery.isError).toBe(true);
    expect(starQuery.text).toContain("SELECT *");

    const writeQuery = callMcpToolSync(spec, "sqlite_read_aggregates", {
      sql: "DROP TABLE raw_orders",
    });
    expect(writeQuery.isError).toBe(true);
    expect(writeQuery.text).toContain("Only read-only");
  });

  test("factory.vcs.transport=mcp drives full branch -> PR -> review comment -> approve -> merge over git-pr-mcp", async () => {
    const tmp = makeTempDir("sdd-git-mcp-");
    setProjectStack({ rootDir: tmp, factory: "headless" });

    // Verify tools/list on git-pr-mcp
    const tools = listMcpToolsSync({ command: process.execPath, args: [GIT_PR_MCP_SCRIPT], cwd: tmp });
    expect(tools.map((t) => t.name)).toContain("vcs_ensure_change_pr");
    expect(tools.map((t) => t.name)).toContain("vcs_merge_pr");

    // Configure factory.vcs with transport: "mcp"
    const proj = loadProject(tmp);
    proj.config.factory = {
      ...(proj.config.factory ?? {}),
      driver: "mock",
      worktree_isolation: false,
      vcs: {
        provider: "local-git",
        transport: "mcp",
        mcp_server: "sdd_git_pr",
        base_branch: "main",
        branch_prefix: "sdd/",
        merge_strategy: "merge",
        auto_merge_on_approve: true,
        auto_init_git: true,
      },
    };
    fs.writeFileSync(path.join(tmp, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    expect(createVcsAdapter(proj.config.factory.vcs).config.transport).toBe("mcp");

    const ctx = proj.context;
    ctx.stage.current = "implementation";
    ctx.gates.gate_3_spec.status = "approved";
    ctx.gates.gate_4_plan.status = "approved";
    ctx.tasks = [
      {
        id: "T-01",
        title: "MCP branch task",
        slice_type: "vertical_slice",
        seam: "mcp_seam",
        status: "ready",
        blocked_by: [],
        output_paths: ["src/mcp_built.ts"],
        spec_refs: ["REQ-01"],
      },
    ];
    persistContext(tmp, ctx);

    const res = await runFactory({
      rootDir: tmp,
      autonomous: true,
      enforceStageGatekeepers: false,
      mockHandler: async (brief) => {
        if (brief.stage === "implementation") {
          fs.mkdirSync(path.join(brief.cwd, "src"), { recursive: true });
          fs.writeFileSync(path.join(brief.cwd, "src/mcp_built.ts"), "export const viaMcp = true;\n", "utf8");
        }
        return { ok: true, summary: `done ${brief.stage}`, durationMs: 1 };
      },
    });

    expect(res.status).toBe("DONE");
    expect(res.pullRequest?.id).toBe("PR-1");
    expect(res.pullRequest?.status).toBe("merged");
    expect(res.pullRequest?.merge_commit).toBeTruthy();

    const pr = readPullRequest(tmp, "PR-1");
    expect(pr?.comments.some((c) => c.role === "reviewer_standards" && c.verdict === "PASS")).toBe(true);
    expect(pr?.comments.some((c) => c.verdict === "MERGED")).toBe(true);
    expect(fs.existsSync(path.join(tmp, "src/mcp_built.ts"))).toBe(true);
  }, 30_000);

  test("compiler emits .mcp.json when .sdd/tools.yaml defines kind: mcp capabilities or vcs.transport=mcp", () => {
    const tmp = makeTempDir("sdd-compile-mcp-");
    fs.writeFileSync(
      path.join(tmp, ".sdd/tools.yaml"),
      `version: "0.1.0"
capabilities:
  sqlite_readonly_mcp:
    kind: "mcp"
    server_name: "sqlite_readonly_mcp"
    command: "bun"
    args: ["scripts/mcp/sqlite-readonly-mcp.ts", "--db", "data/warehouse.sqlite"]
    read_only: true
`,
      "utf8",
    );

    const compiled = compileProject({ rootDir: tmp });
    expect(compiled.ok).toBe(true);
    const mcpJsonPath = path.join(tmp, ".mcp.json");
    expect(fs.existsSync(mcpJsonPath)).toBe(true);

    const parsed = JSON.parse(fs.readFileSync(mcpJsonPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(parsed.mcpServers.sqlite_readonly_mcp).toEqual({
      command: "bun",
      args: ["scripts/mcp/sqlite-readonly-mcp.ts", "--db", "data/warehouse.sqlite"],
    });
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);
  });
});
