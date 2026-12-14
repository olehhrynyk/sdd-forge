#!/usr/bin/env bun
/**
 * Zero-dependency Read-Only SQLite MCP Server (JSON-RPC 2.0 over stdio).
 *
 * Security & SDD Constitution Guardrails:
 *   1. Opens SQLite with `{ readonly: true }`.
 *   2. Rejects any write/DDL/attach SQL keywords mechanically.
 *   3. Detects PII columns automatically (`email`, `phone`, `ssn`, `address`, `dob`, `password`, `token`, `secret`)
 *      and blocks raw unaggregated projection of PII columns (`SELECT customer_email` or `SELECT *` on a PII table).
 *
 * Tools exposed:
 *   - sqlite_list_tables()
 *   - sqlite_describe_table({ table })
 *   - sqlite_read_aggregates({ sql, params? })
 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";

const PII_PATTERN = /(email|phone|ssn|social_security|passport|credit_card|iban|address|dob|birth|password|secret|token)/i;
const MUTATION_PATTERN = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK)\b/i;

function resolveDbPath(): string {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--db" && args[i + 1]) {
      return path.resolve(process.cwd(), args[i + 1]);
    }
  }
  if (process.env.SDD_SQLITE_DB) {
    return path.resolve(process.cwd(), process.env.SDD_SQLITE_DB);
  }
  return path.resolve(process.cwd(), "data/warehouse.sqlite");
}

function getAllPiiColumns(db: Database): Set<string> {
  const tables = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all();
  const piiCols = new Set<string>();
  for (const t of tables) {
    const cols = db.query<{ name: string }, []>(`PRAGMA table_info("${t.name.replace(/"/g, '""')}")`).all();
    for (const c of cols) {
      if (PII_PATTERN.test(c.name)) {
        piiCols.add(c.name.toLowerCase());
      }
    }
  }
  return piiCols;
}

function validateSafeAggregateSql(sql: string, piiCols: Set<string>): { ok: boolean; error?: string } {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (!trimmed) return { ok: false, error: "Empty SQL query." };
  if (trimmed.includes(";")) {
    return { ok: false, error: "Multi-statement SQL is blocked in read-only MCP." };
  }
  if (!/^(SELECT|WITH|PRAGMA)\b/i.test(trimmed)) {
    return { ok: false, error: "Only read-only SELECT, WITH, or PRAGMA statements are permitted." };
  }
  if (MUTATION_PATTERN.test(trimmed)) {
    return { ok: false, error: "Mutation/DDL keywords are mechanically blocked by sqlite-readonly-mcp." };
  }
  if (/^PRAGMA\s+writable_schema/i.test(trimmed)) {
    return { ok: false, error: "PRAGMA writable_schema is blocked." };
  }
  if (/\bSELECT\s+\*/i.test(trimmed) && piiCols.size > 0) {
    return { ok: false, error: "SELECT * is blocked when warehouse contains PII candidate columns (zero raw PII policy)." };
  }

  // Ensure any referenced PII column only appears inside aggregate/predicate wrappers, never as a raw projected column
  const selectClauseMatch = /^SELECT\s+([\s\S]*?)\s+FROM\b/i.exec(trimmed);
  if (selectClauseMatch) {
    const selectClause = selectClauseMatch[1];
    for (const pii of piiCols) {
      const colRe = new RegExp(`\\b${pii}\\b`, "i");
      if (colRe.test(selectClause)) {
        // Allow only inside COUNT(...) / SUM(...) / LENGTH(...)
        const strippedAgg = selectClause.replace(
          new RegExp(`\\b(?:COUNT|SUM|LENGTH)\\s*\\([^)]*\\b${pii}\\b[^)]*\\)`, "gi"),
          "",
        );
        if (colRe.test(strippedAgg)) {
          return {
            ok: false,
            error: `Raw projection of PII candidate column '${pii}' is blocked (zero raw PII policy). Use metadata or COUNT() aggregates only.`,
          };
        }
      }
    }
  }
  return { ok: true };
}

const TOOLS = [
  {
    name: "sqlite_list_tables",
    description:
      "List all user tables in the local read-only SQLite warehouse with row counts, PII candidate columns, and enforced PRIMARY KEY status (zero raw PII).",
    inputSchema: {
      type: "object",
      properties: {
        db_path: { type: "string", description: "Optional override path to SQLite DB" },
      },
    },
  },
  {
    name: "sqlite_describe_table",
    description:
      "Return column metadata (name, type, notnull, pk, pii_candidate) for a single SQLite table without reading raw row values.",
    inputSchema: {
      type: "object",
      required: ["table"],
      properties: {
        table: { type: "string", description: "Table name to inspect" },
        db_path: { type: "string", description: "Optional override path to SQLite DB" },
      },
    },
  },
  {
    name: "sqlite_read_aggregates",
    description:
      "Run a strictly read-only SELECT/WITH/PRAGMA aggregate query against local SQLite. Blocks writes, SELECT *, and raw PII column projections.",
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        sql: { type: "string", description: "Read-only SELECT/PRAGMA query" },
        params: { type: "array", items: { type: ["string", "number", "null"] }, description: "Optional positional bind parameters" },
        db_path: { type: "string", description: "Optional override path to SQLite DB" },
      },
    },
  },
];

function handleToolCall(name: string, args: Record<string, unknown>): { isError?: boolean; content: Array<{ type: "text"; text: string }> } {
  const dbPath = typeof args.db_path === "string" && args.db_path.trim()
    ? path.resolve(process.cwd(), args.db_path)
    : resolveDbPath();

  if (!fs.existsSync(dbPath)) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: `SQLite database not found at ${dbPath}` }) }],
    };
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    if (name === "sqlite_list_tables") {
      const tables = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();
      const summary = tables.map((t) => {
        const quoted = `"${t.name.replace(/"/g, '""')}"`;
        const rowCount = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${quoted}`).get()?.n ?? 0;
        const cols = db
          .query<{ name: string; type: string; notnull: number; pk: number }, []>(`PRAGMA table_info(${quoted})`)
          .all();
        const enforcedPk = cols.filter((c) => c.pk > 0).map((c) => c.name);
        const piiCandidates = cols.filter((c) => PII_PATTERN.test(c.name)).map((c) => c.name);
        return {
          name: t.name,
          row_count: rowCount,
          column_count: cols.length,
          has_enforced_pk: enforcedPk.length > 0,
          enforced_pk_columns: enforcedPk,
          pii_candidates: piiCandidates,
        };
      });
      return {
        content: [{ type: "text", text: JSON.stringify({ db_path: dbPath, raw_pii_captured: false, tables: summary }, null, 2) }],
      };
    }

    if (name === "sqlite_describe_table") {
      const table = String(args.table ?? "").trim();
      if (!table || !/^[A-Za-z0-9_]+$/.test(table)) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `Invalid table name '${table}'` }) }] };
      }
      const cols = db
        .query<{ cid: number; name: string; type: string; notnull: number; dflt_value: string | null; pk: number }, []>(
          `PRAGMA table_info("${table}")`,
        )
        .all();
      if (cols.length === 0) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `Table '${table}' not found` }) }] };
      }
      const rowCount = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM "${table}"`).get()?.n ?? 0;
      const enriched = cols.map((c) => ({
        name: c.name,
        type: c.type || "ANY",
        nullable: c.notnull === 0,
        enforced_pk: c.pk > 0,
        pii_candidate: PII_PATTERN.test(c.name),
      }));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                table,
                row_count: rowCount,
                has_enforced_pk: enriched.some((c) => c.enforced_pk),
                pii_candidates: enriched.filter((c) => c.pii_candidate).map((c) => c.name),
                columns: enriched,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === "sqlite_read_aggregates") {
      const sql = String(args.sql ?? "");
      const piiCols = getAllPiiColumns(db);
      const safe = validateSafeAggregateSql(sql, piiCols);
      if (!safe.ok) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: safe.error }) }] };
      }
      const params = Array.isArray(args.params) ? (args.params as Array<string | number | null>) : [];
      const rows = db.query(sql).all(...params);
      return {
        content: [{ type: "text", text: JSON.stringify({ row_count: rows.length, rows: rows.slice(0, 100) }, null, 2) }],
      };
    }

    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool '${name}'` }) }] };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
    };
  } finally {
    db.close();
  }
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
        serverInfo: { name: "sdd-sqlite-readonly-mcp", version: "0.1.0" },
      },
    });
  } else if (req.method === "notifications/initialized") {
    // Notification — no response required
  } else if (req.method === "ping") {
    writeJsonRpc({ jsonrpc: "2.0", id: req.id ?? null, result: {} });
  } else if (req.method === "tools/list") {
    writeJsonRpc({ jsonrpc: "2.0", id: req.id ?? null, result: { tools: TOOLS } });
  } else if (req.method === "tools/call") {
    const params = req.params ?? {};
    const toolName = String(params.name ?? "");
    const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
    const result = handleToolCall(toolName, toolArgs);
    writeJsonRpc({ jsonrpc: "2.0", id: req.id ?? null, result });
  } else if (req.id !== undefined) {
    writeJsonRpc({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  }
}

// Streaming line-by-line JSON-RPC 2.0 loop (works for persistent Claude Code/Codex MCP AND one-shot clients)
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
