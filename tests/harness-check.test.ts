import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkDriverHarness,
  checkMcpServersPreflight,
  clearHarnessCheckCache,
  formatFactoryDoctorReport,
  resolveAllowedMcpTools,
  runFactoryDoctor,
  type ProbeCommandRunner,
} from "../src/factory/harness-check.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { loadProject } from "../src/loader.ts";
import { expandEnvPlaceholders } from "../src/mcp-client.ts";
import type { LoadedProject } from "../src/types.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");
const EXAMPLE_PRODUCT = path.join(WORKSPACE_ROOT, "data-products/commerce/customer-orders");
const CONTEXT_GRAPH_MCP = path.join(WORKSPACE_ROOT, "scripts/mcp/context-graph-mcp.ts");

describe("IMP-017: Zero-Cost Driver & MCP Harness Preflight (factory doctor) + Unified MCP Policy", () => {
  test("detects missing binary, flag drift, COMPAT-WARN on unknown version, and OpenHands HTTP mode", () => {
    const missingRunner: ProbeCommandRunner = () => ({
      ok: false,
      exitCode: 127,
      stdout: "",
      stderr: "ENOENT: command not found",
      missingBinary: true,
    });
    const miss = checkDriverHarness("claude-cli", { probeRunner: missingRunner, noCache: true });
    expect(miss.status).toBe("FAIL");
    expect(miss.remediation).toContain("SDD_CLAUDE_BIN");

    const driftRunner: ProbeCommandRunner = (args) => {
      if (args.includes("--version")) {
        return { ok: true, exitCode: 0, stdout: "2.1.352 (Claude Code)", stderr: "" };
      }
      return { ok: true, exitCode: 0, stdout: "Usage: claude --output-format json", stderr: "" };
    };
    const drift = checkDriverHarness("claude-cli", { probeRunner: driftRunner, noCache: true });
    expect(drift.status).toBe("FAIL");
    expect(drift.missingFlags).toContain("--allowedTools");
    expect(drift.missingFlags).toContain("--no-session-persistence");

    const unknownVerRunner: ProbeCommandRunner = (args) => {
      if (args.includes("--version")) {
        return { ok: true, exitCode: 0, stdout: "9.0.0-experimental", stderr: "" };
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: "codex exec --ephemeral -o FILE --skip-git-repo-check --json",
        stderr: "",
      };
    };
    const compatWarn = checkDriverHarness("codex-cli", { probeRunner: unknownVerRunner, noCache: true });
    expect(compatWarn.status).toBe("WARN");
    expect(compatWarn.message).toContain("COMPAT-WARN");
    expect(compatWarn.missingFlags).toEqual([]);

    const healthyOhHttp = checkDriverHarness("openhands", {
      env: { SDD_OPENHANDS_SERVER_URL: "http://127.0.0.1:3000" },
      noCache: true,
    });
    expect(healthyOhHttp.status).toBe("PASS");

    const badOhHttp = checkDriverHarness("openhands", {
      env: { SDD_OPENHANDS_SERVER_URL: "not-a-url" },
      noCache: true,
    });
    expect(badOhHttp.status).toBe("FAIL");
  });

  test("caches preflight by executable fingerprint and invalidates when executable changes", () => {
    clearHarnessCheckCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-fake-cli-"));
    try {
      const fakeBin = path.join(tmp, "fake-claude.sh");
      fs.writeFileSync(
        fakeBin,
        `#!/usr/bin/env sh
if [ "$1" = "--version" ]; then echo "2.1.350"; exit 0; fi
echo "Usage: --output-format --allowedTools --tools --permission-mode --no-session-persistence"
`,
        { mode: 0o755 },
      );

      const first = checkDriverHarness("claude-cli", { env: { SDD_CLAUDE_BIN: fakeBin } });
      expect(first.status).toBe("PASS");
      expect(first.cached).toBe(false);

      const second = checkDriverHarness("claude-cli", { env: { SDD_CLAUDE_BIN: fakeBin } });
      expect(second.status).toBe("PASS");
      expect(second.cached).toBe(true);

      // Mutate executable size/content -> fingerprint must invalidate cache
      fs.writeFileSync(
        fakeBin,
        `#!/usr/bin/env sh
if [ "$1" = "--version" ]; then echo "2.1.351"; exit 0; fi
echo "Usage: --output-format --allowedTools --tools --permission-mode --no-session-persistence # updated"
`,
        { mode: 0o755 },
      );
      const third = checkDriverHarness("claude-cli", { env: { SDD_CLAUDE_BIN: fakeBin } });
      expect(third.status).toBe("PASS");
      expect(third.cached).toBe(false);
      expect(third.version).toBe("2.1.351");
    } finally {
      clearHarnessCheckCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("resolves unified MCP tool policy (readonly_servers, allowed_tools, denied_tools) with backward compatibility", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-mcp-policy-"));
    try {
      fs.writeFileSync(
        path.join(tmp, ".mcp.json"),
        JSON.stringify(
          {
            mcpServers: {
              sdd_context_graph: { command: "bun", args: [CONTEXT_GRAPH_MCP] },
              sdd_git_pr: { command: "bun", args: ["scripts/mcp/git-pr-mcp.ts"] },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      // Default backward-compatible behavior (no policy): readonly only gets context_graph
      const compatRo = resolveAllowedMcpTools(tmp, "readonly");
      expect(compatRo.allowedTools).toEqual(["mcp__sdd_context_graph__*"]);

      const compatEdit = resolveAllowedMcpTools(tmp, "edit");
      expect(compatEdit.allowedTools.sort()).toEqual(["mcp__sdd_context_graph__*", "mcp__sdd_git_pr__*"]);

      // Explicit policy restricts allowed tools & blocks denied tools
      const strict = resolveAllowedMcpTools(tmp, "edit", {
        readonly_servers: ["sdd_context_graph"],
        allowed_tools: {
          sdd_context_graph: ["graph_summary", "graph_search"],
          sdd_git_pr: ["pr_comment", "pr_merge"],
        },
        denied_tools: {
          sdd_git_pr: ["pr_merge"],
        },
      });
      expect(strict.allowedTools.sort()).toEqual([
        "mcp__sdd_context_graph__graph_search",
        "mcp__sdd_context_graph__graph_summary",
        "mcp__sdd_git_pr__pr_comment",
      ]);
      expect(strict.deniedTools).toEqual(["mcp__sdd_git_pr__pr_merge"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("probes live bundled MCP server cleanly and fails on broken server or missing allowed_tools", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-mcp-preflight-"));
    try {
      fs.writeFileSync(
        path.join(tmp, ".mcp.json"),
        JSON.stringify(
          {
            mcpServers: {
              healthy_graph: { command: "bun", args: [CONTEXT_GRAPH_MCP, "--root", EXAMPLE_PRODUCT] },
              broken_srv: { command: "nonexistent-sdd-mcp-binary-xyz", args: [] },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const checks = checkMcpServersPreflight(
        tmp,
        {
          allowed_tools: {
            healthy_graph: ["graph_summary", "nonexistent_tool"],
          },
        },
        { timeoutMs: 6_000 },
      );

      const healthyCheck = checks.find((c) => c.server === "healthy_graph")!;
      expect(healthyCheck.status).toBe("FAIL");
      expect(healthyCheck.missingAllowedTools).toEqual(["nonexistent_tool"]);

      const brokenCheck = checks.find((c) => c.server === "broken_srv")!;
      expect(brokenCheck.status).toBe("FAIL");

      // Valid allowed_tools on healthy server passes
      const okChecks = checkMcpServersPreflight(
        tmp,
        { allowed_tools: { healthy_graph: ["graph_summary"] } },
        { timeoutMs: 6_000 },
      );
      expect(okChecks.find((c) => c.server === "healthy_graph")?.status).toBe("PASS");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("runFactoryDoctor formats readable report and orchestrator --preflight fails fast at $0.00 with 0 dispatches", async () => {
    const project = loadProject(EXAMPLE_PRODUCT);
    const missingProbe: ProbeCommandRunner = () => ({
      ok: false,
      exitCode: 127,
      stdout: "",
      stderr: "ENOENT",
      missingBinary: true,
    });

    const report = runFactoryDoctor(EXAMPLE_PRODUCT, project, {
      driverOverrides: ["claude-cli"],
      probeRunner: missingProbe,
      mcpLister: () => [{ name: "graph_summary" }],
      noCache: true,
    });
    expect(report.ok).toBe(false);
    expect(formatFactoryDoctorReport(report)).toContain("SDD Factory Doctor");
    expect(formatFactoryDoctorReport(report)).toContain("[FAIL] claude-cli");

    let dispatched = 0;
    const fakeProj: LoadedProject = {
      ...project,
      config: {
        ...project.config,
        factory: {
          ...project.config.factory,
          driver: "claude-cli",
        },
      },
    };
    expect(fakeProj.config.factory?.driver).toBe("claude-cli");

    const tmp = createTempStarterRepo("sdd-preflight-orch-");
    try {
      const runRes = await runFactory({
        rootDir: tmp,
        driverId: "mock",
        roleDrivers: { stage_reviewer: "codex-cli" },
        preflightCheck: true,
        preflightProbeRunner: missingProbe,
        preflightMcpLister: () => [{ name: "graph_summary" }],
        mockHandler: () => {
          dispatched++;
          return { ok: true, summary: "should not run", durationMs: 1 };
        },
      });
      expect(runRes.status).toBe("ENVIRONMENT_FAILURE");
      expect(runRes.blockedReason).toContain("Preflight harness check failed");
      expect(dispatched).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("expandEnvPlaceholders resolves ${VAR} and ${VAR:-default} safely for secret-free .mcp.json configs", () => {
    const env = {
      SNOWFLAKE_ACCOUNT: "acme-eu.west-1",
      SNOWFLAKE_PASSWORD: "demo-runtime-value",
    };
    expect(expandEnvPlaceholders("${SNOWFLAKE_ACCOUNT}", env)).toBe("acme-eu.west-1");
    expect(expandEnvPlaceholders("${SNOWFLAKE_WAREHOUSE:-ANALYTICS_RO_WH}", env)).toBe("ANALYTICS_RO_WH");
    expect(expandEnvPlaceholders("https://${SNOWFLAKE_ACCOUNT}.snowflakecomputing.com", env)).toBe(
      "https://acme-eu.west-1.snowflakecomputing.com",
    );
    expect(expandEnvPlaceholders("${MISSING_TOKEN}", env)).toBe("");
  });
});
