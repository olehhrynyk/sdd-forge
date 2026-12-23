#!/usr/bin/env bun
/**
 * Zero-dependency Read-Only Black-Box QA Findings Ledger MCP Server (JSON-RPC 2.0 over stdio).
 *
 * Strictly read-only: NEVER executes repro commands from report files and NEVER mutates findings
 * or project state. Serves freshly redacted findings from `qa-findings.json` via 3 tools:
 *   - qa_list_findings({ severity?, surface?, status?, limit? })
 *   - qa_get_finding({ id })
 *   - qa_get_repro({ id })
 */
import path from "node:path";
import { readSanitizedQaFindingsReport, untestedQaChecks } from "../../src/qa-findings.ts";

function resolveReportPath(): string {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--report" && args[i + 1]) {
      return path.resolve(process.cwd(), args[i + 1]);
    }
  }
  if (process.env.SDD_QA_REPORT?.trim()) {
    return path.resolve(process.cwd(), process.env.SDD_QA_REPORT.trim());
  }
  return path.resolve(process.cwd(), ".qa-reports/qa-findings.json");
}

const TOOLS = [
  {
    name: "qa_list_findings",
    description:
      "List redacted black-box QA findings from the findings ledger, optionally filtered by severity, surface, or status (verified|flaky). `notTested` lists the checks that were asked for and did not run: no findings there does not mean no bugs. Strictly read-only.",
    inputSchema: {
      type: "object",
      properties: {
        severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
        surface: { type: "string", enum: ["ui", "api", "data", "semantic", "ai", "cross-surface"] },
        status: { type: "string", enum: ["verified", "flaky"] },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "qa_get_finding",
    description:
      "Retrieve full redacted details (expected, actual, evidence, repro descriptor, fingerprint) for a single QA finding ID such as QA-001.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    },
  },
  {
    name: "qa_get_repro",
    description:
      "Retrieve the deterministic read-only reproduction descriptor (HTTP URL/method, read-only SQL, or tool invocation hint) for a finding ID without executing it.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    },
  },
];

function handleToolCall(reportPath: string, name: string, args: Record<string, unknown>) {
  let report;
  try {
    report = readSanitizedQaFindingsReport(reportPath);
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
    };
  }

  if (name === "qa_list_findings") {
    const severity = typeof args.severity === "string" ? args.severity : undefined;
    const surface = typeof args.surface === "string" ? args.surface : undefined;
    const status = typeof args.status === "string" ? args.status : undefined;
    const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(100, Math.floor(args.limit)) : 50;

    const filtered = report.findings
      .filter((f) => {
        if (severity && f.severity !== severity) return false;
        if (surface && f.surface !== surface) return false;
        if (status && f.status !== status) return false;
        return true;
      })
      .slice(0, limit);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              generatedAt: report.generatedAt,
              targetRoot: report.targetRoot,
              environment: report.environment,
              summary: report.summary,
              checks: report.checks,
              notTested: untestedQaChecks(report),
              returned: filtered.length,
              findings: filtered.map((f) => ({
                id: f.id,
                fingerprint: f.fingerprint,
                status: f.status,
                severity: f.severity,
                surface: f.surface,
                adapter: f.adapter,
                failureClass: f.failureClass,
                title: f.title,
                target: f.target,
                reproRuns: f.reproRuns,
                reproPassed: f.reproPassed,
                occurrences: f.occurrences,
              })),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (name === "qa_get_finding") {
    const id = String(args.id ?? "").trim().toUpperCase();
    const found = report.findings.find((f) => f.id.toUpperCase() === id);
    if (!found) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: `Finding '${id}' not found` }) }],
      };
    }
    return {
      content: [{ type: "text", text: JSON.stringify(found, null, 2) }],
    };
  }

  if (name === "qa_get_repro") {
    const id = String(args.id ?? "").trim().toUpperCase();
    const found = report.findings.find((f) => f.id.toUpperCase() === id);
    if (!found) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: `Finding '${id}' not found` }) }],
      };
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              id: found.id,
              status: found.status,
              severity: found.severity,
              surface: found.surface,
              target: found.target,
              expected: found.expected,
              actual: found.actual,
              repro: found.repro,
              evidence: found.evidence,
              ...(found.artifacts && found.artifacts.length > 0 ? { artifacts: found.artifacts } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: `Unknown or unsupported tool '${name}' (qa-findings-mcp is strictly read-only: qa_list_findings, qa_get_finding, qa_get_repro).`,
        }),
      },
    ],
  };
}

function sendMessage(msg: unknown) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function main() {
  const reportPath = resolveReportPath();
  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let newlineIdx = buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const rawLine = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      newlineIdx = buffer.indexOf("\n");
      if (!rawLine) continue;

      let req: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
      try {
        req = JSON.parse(rawLine) as typeof req;
      } catch {
        continue;
      }

      if (req.method === "initialize") {
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "sdd-qa-findings-mcp", version: "0.1.0" },
          },
        });
      } else if (req.method === "notifications/initialized") {
        // Notification — no response required
      } else if (req.method === "tools/list") {
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          result: { tools: TOOLS },
        });
      } else if (req.method === "tools/call") {
        const name = String(req.params?.name ?? "");
        const args = (req.params?.arguments as Record<string, unknown>) ?? {};
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          result: handleToolCall(reportPath, name, args),
        });
      } else if (req.id !== undefined) {
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        });
      }
    }
  }
}

main().catch((err) => {
  process.stderr.write(`sdd-qa-findings-mcp error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
