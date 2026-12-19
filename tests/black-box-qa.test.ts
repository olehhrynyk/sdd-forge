import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectQaEnvironment,
  resolveEnvOnlyDsn,
  runBlackBoxQa,
  validateQaHttpMethod,
  validateQaTargetUrl,
  validateReadOnlySql,
} from "../src/black-box-qa.ts";
import { callMcpToolSync, listMcpToolsSync } from "../src/mcp-client.ts";
import { buildQaFindingsLedger, readSanitizedQaFindingsReport, redactQaText } from "../src/qa-findings.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Isolated Adaptive Black-Box QA Harness, Database-Agnostic Data Adapters & Read-Only MCP", () => {
  test("1. Safety guardrails enforce loopback default, redirect SSRF protection, method walls, read-only SQL, and env-only DSNs", () => {
    // Loopback allowed by default; non-loopback blocked without BOTH allow_hosts & allowNonLocal
    expect(validateQaTargetUrl("http://127.0.0.1:4000/health", { allowHosts: [], allowNonLocal: false }).ok).toBe(true);
    expect(validateQaTargetUrl("http://localhost:8080/", { allowHosts: [], allowNonLocal: false }).ok).toBe(true);
    expect(validateQaTargetUrl("https://api.example.com/v1", { allowHosts: [], allowNonLocal: false }).ok).toBe(false);
    expect(validateQaTargetUrl("https://api.example.com/v1", { allowHosts: ["api.example.com"], allowNonLocal: false }).ok).toBe(false);
    expect(validateQaTargetUrl("https://api.example.com/v1", { allowHosts: ["api.example.com"], allowNonLocal: true }).ok).toBe(true);
    expect(validateQaTargetUrl("http://user:pass@127.0.0.1:4000/", { allowHosts: [], allowNonLocal: false }).ok).toBe(false);

    // HTTP method safety
    expect(validateQaHttpMethod("GET", { allowMutations: false, environment: "production" }).ok).toBe(true);
    expect(validateQaHttpMethod("POST", { allowMutations: false, environment: "local" }).ok).toBe(false);
    expect(validateQaHttpMethod("POST", { allowMutations: true, environment: "staging" }).ok).toBe(false);
    expect(validateQaHttpMethod("POST", { allowMutations: true, environment: "production" }).ok).toBe(false);
    expect(validateQaHttpMethod("POST", { allowMutations: true, environment: "disposable" }).ok).toBe(true);

    // Read-only SQL wall across ALL database engines
    expect(validateReadOnlySql("SELECT count(*) FROM orders").ok).toBe(true);
    expect(validateReadOnlySql("WITH cte AS (SELECT 1) SELECT * FROM cte;").ok).toBe(true);
    expect(validateReadOnlySql("DELETE FROM orders").ok).toBe(false);
    expect(validateReadOnlySql("SELECT 1; DROP TABLE orders").ok).toBe(false);
    expect(validateReadOnlySql("ATTACH DATABASE '/tmp/x.db' AS x").ok).toBe(false);

    // Env-only DSN check
    const fakeDsn = ["postgres", "://admin:supersecret@db.internal:5432/prod"].join("");
    expect(resolveEnvOnlyDsn(fakeDsn).ok).toBe(false);
    expect(resolveEnvOnlyDsn("NONEXISTENT_QA_TEST_DSN_999").ok).toBe(false);
  });

  test("2. Standalone non-SDD repo detection & execution across UI + API + SQLite Data with 2/2 repro, flaky quarantine, dedup, SSRF redirect block & redaction", async () => {
    const repo = makeTempDir("sdd-qa-standalone-");
    // Deliberately NO .sdd/ directory — works on ANY arbitrary repo!
    fs.writeFileSync(path.join(repo, "PRD.md"), "# Orders App\n- GET /health returns 200\n- No 500s\n", "utf8");
    fs.writeFileSync(
      path.join(repo, "openapi.json"),
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Demo", version: "1.0.0" },
        paths: {
          "/health": { get: { summary: "Health", responses: { "200": { description: "ok" } } } },
          "/broken": { get: { summary: "Broken", responses: { "200": { description: "ok" } } } },
          "/flaky": { get: { summary: "Flaky", responses: { "200": { description: "ok" } } } },
          "/ssrf-redirect": { get: { summary: "Redirect escape", responses: { "200": { description: "ok" } } } },
        },
      }),
      "utf8",
    );

    const dbPath = path.join(repo, "analytics.sqlite");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE mart_orders (order_id TEXT, amount REAL, contact TEXT);
      INSERT INTO mart_orders VALUES ('O-1', -50.0, 'alice@example-corp.com');
      INSERT INTO mart_orders VALUES ('O-2', 120.0, 'hashed_only');
    `);
    db.close();

    // Synthetic token assembled dynamically so git staged secret scan never flags test source
    const syntheticPat = ["ghp", "A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8"].join("_");
    let flakyCounter = 0;

    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/health") {
          return new Response(JSON.stringify({ status: "ok" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.pathname === "/broken") {
          return new Response(`Internal error for alice@example-corp.com with token ${syntheticPat}`, { status: 500 });
        }
        if (u.pathname === "/flaky") {
          flakyCounter++;
          if (flakyCounter % 2 === 1) {
            return new Response("transient failure", { status: 503 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.pathname === "/ssrf-redirect") {
          return new Response(null, {
            status: 302,
            headers: { Location: "http://169.254.169.254/latest/meta-data/" },
          });
        }
        if (u.pathname === "/ui") {
          return new Response(
            `<!doctype html><html><head><script src="/missing-bundle.js"></script></head><body><h1>Demo App</h1></body></html>`,
            { status: 200, headers: { "Content-Type": "text/html" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${srv.port}`;
      const detect = detectQaEnvironment(repo, () => null);
      expect(detect.isSddProject).toBe(false);
      expect(detect.detectedFiles.requirements).toContain("PRD.md");
      expect(detect.detectedFiles.openapi).toContain("openapi.json");
      expect(detect.detectedFiles.sqliteDbs).toContain("analytics.sqlite");

      const runRes = await runBlackBoxQa({
        targetRoot: repo,
        binaryProbe: () => null, // Simulate zero external tools installed -> pure zero-dep built-in fallback
        configOverride: {
          environment: "local",
          min_repro_runs: 2,
          surfaces: {
            api: {
              base_url: baseUrl,
              openapi: "openapi.json",
              routes: [
                { path: "/health", method: "GET", expected_status: 200, expect_json_keys: ["status"] },
              ],
            },
            ui: {
              url: `${baseUrl}/ui`,
              playwright_spec: "tests/e2e.spec.ts",
              expect_text: ["Demo App"],
            },
            data: {
              engine: "sqlite",
              path: "analytics.sqlite",
              queries: [
                { name: "no_negative_amounts", sql: "SELECT * FROM mart_orders WHERE amount < 0", expect_max_rows: 0, severity: "critical" },
                { name: "pii_check", sql: "SELECT order_id, contact FROM mart_orders", expect_min_rows: 1 },
                { name: "forbidden_write", sql: "DELETE FROM mart_orders" },
              ],
            },
          },
        },
      });

      const r = runRes.report;
      expect(r.surfacesEvaluated).toEqual(["api", "ui", "data"]);
      expect(runRes.jsonPath && fs.existsSync(runRes.jsonPath)).toBe(true);
      expect(runRes.mdPath && fs.existsSync(runRes.mdPath)).toBe(true);

      // Skipped external tools reported cleanly without auto-installing
      expect(r.skippedSurfaces.some((s) => s.adapter === "schemathesis")).toBe(true);
      expect(r.skippedSurfaces.some((s) => s.adapter === "playwright")).toBe(true);

      // Deterministic 500 -> verified; alternating 503/200 -> quarantined as non-blocking flaky
      const brokenFinding = r.findings.find((f) => f.target.includes("/broken"));
      expect(brokenFinding?.status).toBe("verified");
      expect(brokenFinding?.reproRuns).toBe(2);
      expect(brokenFinding?.reproPassed).toBe(0);

      const flakyFinding = r.findings.find((f) => f.target.includes("/flaky"));
      expect(flakyFinding?.status).toBe("flaky");
      expect(flakyFinding?.reproRuns).toBe(2);
      expect(flakyFinding?.reproPassed).toBe(1);

      // SSRF redirect bounce from loopback -> 169.254.169.254 blocked mechanically!
      const ssrfFinding = r.findings.find((f) => f.target.includes("/ssrf-redirect"));
      expect(ssrfFinding?.status).toBe("verified");
      expect(ssrfFinding?.failureClass).toBe("safety_policy_violation");

      // UI broken static asset caught cleanly by built-in UI HTTP probe
      expect(r.findings.some((f) => f.surface === "ui" && f.failureClass === "broken_ui_asset")).toBe(true);

      // Data invariants + PII leak + read-only SQL wall all caught
      expect(r.findings.some((f) => f.surface === "data" && f.failureClass === "data_invariant_violation")).toBe(true);
      expect(r.findings.some((f) => f.surface === "data" && f.failureClass === "pii_leak")).toBe(true);
      expect(r.findings.some((f) => f.surface === "data" && f.failureClass === "readonly_sql_policy_violation")).toBe(true);

      // Strict redaction in BOTH JSON and Markdown output
      const rawJson = fs.readFileSync(runRes.jsonPath!, "utf8");
      const rawMd = fs.readFileSync(runRes.mdPath!, "utf8");
      expect(rawJson).not.toContain(syntheticPat);
      expect(rawMd).not.toContain(syntheticPat);
      expect(rawJson).not.toContain("alice@example-corp.com");
      expect(rawMd).not.toContain("alice@example-corp.com");
      expect(rawJson).toContain("[REDACTED:github-pat]");
      expect(rawJson).toContain("[REDACTED:email]");
    } finally {
      srv.stop(true);
    }
  });

  test("3. Database-agnostic Data Adapter supports graceful DuckDB skip AND generic read-only MCP warehouse queries", async () => {
    const repo = makeTempDir("sdd-qa-db-adapters-");
    // 3a. Missing duckdb CLI -> clean skippedSurfaces reason (no crash / no auto-install)
    const duckRes = await runBlackBoxQa({
      targetRoot: repo,
      writeReports: false,
      binaryProbe: () => null,
      configOverride: {
        surfaces: {
          data: {
            engine: "duckdb",
            path: "warehouse.duckdb",
            queries: [{ name: "q1", sql: "SELECT 1 AS n", expect_min_rows: 1 }],
          },
        },
      },
    });
    expect(duckRes.report.skippedSurfaces.some((s) => s.adapter === "duckdb")).toBe(true);

    // 3b. MCP data engine works against ANY database/warehouse behind a read-only MCP server
    const dbPath = path.join(repo, "warehouse.sqlite");
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE fact_sales (id INT, revenue REAL); INSERT INTO fact_sales VALUES (1, -10.0);`);
    db.close();

    const sqliteMcp = path.resolve(import.meta.dir, "../scripts/mcp/sqlite-readonly-mcp.ts");
    fs.writeFileSync(
      path.join(repo, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          warehouse: {
            command: process.execPath,
            args: [sqliteMcp, "--db", dbPath],
          },
        },
      }),
      "utf8",
    );

    // Without operator CLI/option `allowMcpExec: true`, MCP execution from .mcp.json is fail-closed skipped
    // EVEN IF repo config attempts to self-authorize with `allow_mcp_exec: true`!
    const mcpBlockedRes = await runBlackBoxQa({
      targetRoot: repo,
      writeReports: false,
      configOverride: {
        allow_mcp_exec: true,
        min_repro_runs: 2,
        surfaces: {
          data: {
            engine: "mcp",
            mcp_server: "warehouse",
            mcp_tool: "sqlite_read_aggregates",
            queries: [{ name: "q", sql: "SELECT COUNT(*) FROM fact_sales", expect_max_rows: 0 }],
          },
        },
      },
    });
    expect(mcpBlockedRes.report.skippedSurfaces.some((s) => s.adapter === "mcp" && s.reason.includes("--allow-mcp-exec"))).toBe(true);

    const mcpDataRes = await runBlackBoxQa({
      targetRoot: repo,
      writeReports: false,
      allowMcpExec: true,
      configOverride: {
        min_repro_runs: 2,
        surfaces: {
          data: {
            engine: "mcp",
            mcp_server: "warehouse",
            mcp_tool: "sqlite_read_aggregates",
            queries: [
              {
                name: "negative_revenue_via_mcp",
                sql: "SELECT COUNT(*) AS bad_rows FROM fact_sales WHERE revenue < 0",
                expect_max_rows: 0,
              },
            ],
          },
        },
      },
    });
    expect(mcpDataRes.report.surfacesEvaluated).toContain("data");
    expect(mcpDataRes.report.findings.some((f) => f.adapter === "mcp:warehouse" && f.status === "verified")).toBe(true);
  });

  test("4. Deduplication collapses identical fingerprints and read-only QA Findings MCP server exposes only read tools with fresh redaction", () => {
    const repo = makeTempDir("sdd-qa-mcp-");
    const syntheticPat = ["ghp", "Z9Y8X7W6V5U4T3S2R1Q0P9O8N7M6L5K4J3I2"].join("_");
    const report = buildQaFindingsLedger({
      targetRoot: repo,
      environment: "local",
      minReproRuns: 2,
      requirements: ["PRD.md"],
      surfacesEvaluated: ["api"],
      toolsDetected: { bun_http: true },
      skippedSurfaces: [],
      rawFindings: [
        {
          severity: "high",
          surface: "api",
          adapter: "bun_http",
          failureClass: "http_5xx",
          title: "HTTP 500 on /orders",
          target: `http://127.0.0.1:4000/orders?token=${syntheticPat}`,
          expected: "HTTP 200",
          actual: "HTTP 500 user=bob@example-corp.com",
          reproRuns: 2,
          reproPassed: 0,
          repro: { kind: "http", method: "GET", url: `http://127.0.0.1:4000/orders?token=${syntheticPat}`, summary: "GET /orders" },
        },
        // Exact duplicate finding -> must deduplicate to occurrences=2
        {
          severity: "critical",
          surface: "api",
          adapter: "bun_http",
          failureClass: "http_5xx",
          title: "HTTP 500 on /orders",
          target: `http://127.0.0.1:4000/orders?token=${syntheticPat}`,
          expected: "HTTP 200",
          actual: "HTTP 500 user=bob@example-corp.com",
          reproRuns: 2,
          reproPassed: 0,
          repro: { kind: "http", method: "GET", url: `http://127.0.0.1:4000/orders?token=${syntheticPat}`, summary: "GET /orders" },
        },
      ],
    });

    expect(report.findings.length).toBe(1);
    expect(report.findings[0].occurrences).toBe(2);
    expect(report.findings[0].severity).toBe("critical");
    expect(redactQaText("Authorization: Bearer secret123456")).toContain("[REDACTED:header-secret]");

    const reportPath = path.join(repo, "qa-findings.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    const reread = readSanitizedQaFindingsReport(reportPath);
    expect(reread.findings[0].id).toBe("QA-001");

    const mcpScript = path.resolve(import.meta.dir, "../scripts/mcp/qa-findings-mcp.ts");
    const serverCfg = { command: process.execPath, args: [mcpScript, "--report", reportPath], cwd: repo };

    // Strictly read-only tool surface (no command execution, no status mutation!)
    const tools = listMcpToolsSync(serverCfg);
    expect(tools.map((t) => t.name).sort()).toEqual(["qa_get_finding", "qa_get_repro", "qa_list_findings"]);

    const listRes = callMcpToolSync(serverCfg, "qa_list_findings", { status: "verified" });
    expect(listRes.isError).toBe(false);
    expect(listRes.text).toContain("QA-001");
    expect(listRes.text).not.toContain(syntheticPat);
    expect(listRes.text).not.toContain("bob@example-corp.com");

    const reproRes = callMcpToolSync(serverCfg, "qa_get_repro", { id: "QA-001" });
    expect(reproRes.isError).toBe(false);
    expect(reproRes.text).toContain("REDACTED");

    // Attempted unknown/mutation tool is rejected cleanly
    const mutRes = callMcpToolSync(serverCfg, "qa_set_bug_status", { id: "QA-001", status: "fixed" });
    expect(mutRes.isError).toBe(true);
  });
});
