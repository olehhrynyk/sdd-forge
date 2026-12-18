#!/usr/bin/env bun
/**
 * Zero-dependency File-Backed DeLM Shared Context Board MCP Server (JSON-RPC 2.0 over stdio).
 *
 * Opt-in via `factory.context_board.enabled: true` + `factory.context_board.mcp: true`.
 * Exposes 4 tools backed by `<git-common-dir>/sdd-state/board/<scope>/`:
 *   - board_post({ type, body, author, anchor?, evidence?, detail?, scope?, run_id? })
 *   - board_snapshot({ reader_id, scope?, max_entries?, max_bytes? })
 *   - board_grep({ query, scope?, limit? })
 *   - board_unfold({ id, scope? })
 */
import path from "node:path";
import {
  type ContextBoardGistType,
  getUnreadBoardSnapshot,
  grepBoard,
  postBoardGist,
  unfoldBoardGist,
} from "../../src/factory/context-board.ts";

function resolveRootDir(): string {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && args[i + 1]) {
      return path.resolve(process.cwd(), args[i + 1]);
    }
  }
  return process.cwd();
}

function resolveDefaultScope(): string {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--scope" && args[i + 1]) {
      return args[i + 1];
    }
  }
  return process.env.SDD_BOARD_SCOPE?.trim() || "repo";
}

const TOOLS = [
  {
    name: "board_post",
    description:
      "Post a length-capped typed gist (FACT, OBSERVED, FAIL, CLAIM <=120 chars; PATCH_SUMMARY, SUGGESTION <=300 chars with mandatory concrete evidence=) to the shared context board. Secrets and raw email PII are mechanically blocked.",
    inputSchema: {
      type: "object",
      required: ["type", "body", "author"],
      properties: {
        type: {
          type: "string",
          enum: ["FACT", "OBSERVED", "FAIL", "CLAIM", "PATCH_SUMMARY", "SUGGESTION"],
        },
        body: { type: "string" },
        author: { type: "string" },
        anchor: { type: "string" },
        evidence: { type: "string" },
        detail: { type: "string" },
        scope: { type: "string" },
        run_id: { type: "string" },
      },
    },
  },
  {
    name: "board_snapshot",
    description:
      "Read unread, non-expired, non-superseded peer gists for a reader_id (strictly bounded by entry and byte caps) and advance that reader's cursor.",
    inputSchema: {
      type: "object",
      required: ["reader_id"],
      properties: {
        reader_id: { type: "string" },
        scope: { type: "string" },
        max_entries: { type: "number" },
        max_bytes: { type: "number" },
      },
    },
  },
  {
    name: "board_grep",
    description: "Search persisted board history (including expired claims and superseded entries) by case-insensitive query.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        scope: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "board_unfold",
    description: "Retrieve the optional full detail spill file (up to 64 KiB) for a gist ID such as G3.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        scope: { type: "string" },
      },
    },
  },
];

function handleToolCall(rootDir: string, defaultScope: string, name: string, args: Record<string, unknown>) {
  const scope = typeof args.scope === "string" && args.scope.trim() ? args.scope.trim() : defaultScope;

  if (name === "board_post") {
    const res = postBoardGist(rootDir, scope, {
      type: String(args.type ?? "") as ContextBoardGistType,
      body: String(args.body ?? ""),
      author: String(args.author ?? "worker"),
      anchor: typeof args.anchor === "string" ? args.anchor : undefined,
      evidence: typeof args.evidence === "string" ? args.evidence : undefined,
      detail: typeof args.detail === "string" ? args.detail : undefined,
      runId: typeof args.run_id === "string" ? args.run_id : undefined,
    });
    return {
      isError: !res.ok,
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
    };
  }

  if (name === "board_snapshot") {
    const res = getUnreadBoardSnapshot(rootDir, scope, String(args.reader_id ?? "reader"), {
      maxEntries: typeof args.max_entries === "number" ? args.max_entries : undefined,
      maxBytes: typeof args.max_bytes === "number" ? args.max_bytes : undefined,
    });
    return {
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
    };
  }

  if (name === "board_grep") {
    const res = grepBoard(rootDir, scope, String(args.query ?? ""), {
      limit: typeof args.limit === "number" ? args.limit : undefined,
    });
    return {
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
    };
  }

  if (name === "board_unfold") {
    const res = unfoldBoardGist(rootDir, scope, String(args.id ?? ""));
    return {
      isError: !res.found,
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
    };
  }

  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool: ${name}` }) }],
  };
}

function sendMessage(msg: unknown) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function main() {
  const rootDir = resolveRootDir();
  const defaultScope = resolveDefaultScope();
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
            serverInfo: { name: "sdd-context-board-mcp", version: "0.1.0" },
          },
        });
      } else if (req.method === "notifications/initialized") {
        // No response required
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
          result: handleToolCall(rootDir, defaultScope, name, args),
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
  process.stderr.write(`sdd-context-board-mcp error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
