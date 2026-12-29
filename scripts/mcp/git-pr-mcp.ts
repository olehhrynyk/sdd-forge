#!/usr/bin/env bun
/**
 * Zero-dependency Local Git & Pull Request MCP Server (JSON-RPC 2.0 over stdio).
 *
 * Exposes standard VCS/PR tools for SDD Factory (`transport: "mcp"`) AND for live coding agents:
 *   - vcs_ensure_change_pr
 *   - vcs_commit_stage
 *   - vcs_post_pr_comment
 *   - vcs_record_pr_approval
 *   - vcs_merge_pr
 *   - vcs_list_prs
 *
 * Configured for local Git use by default; in production swap `factory.vcs.mcp_command`
 * and `factory.vcs.mcp_tool_map` to point at GitHub/GitLab MCP without changing framework code.
 */
import path from "node:path";
import { AGENT_ROLE_ENV } from "../../src/factory/decision-guard.ts";
import { evaluateProtectedChangePolicy, isAutonomousActor, isValidHumanActor } from "../../src/guardrails.ts";
import {
  LocalGitVcsAdapter,
  listPullRequests,
  readPullRequest,
} from "../../src/factory/vcs/index.ts";
import type { PullRequestComment, VcsConfig } from "../../src/types.ts";

const TOOLS = [
  {
    name: "vcs_ensure_change_pr",
    description: "Create or checkout the Git change branch for an SDD initiative and open/resume its Pull Request.",
    inputSchema: {
      type: "object",
      required: ["initiative_id", "title"],
      properties: {
        root_dir: { type: "string" },
        initiative_id: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        vcs_config: { type: "object" },
      },
    },
  },
  {
    name: "vcs_commit_stage",
    description: "Stage and commit current stage artifacts onto the active change branch.",
    inputSchema: {
      type: "object",
      required: ["pr_id", "stage", "message"],
      properties: {
        root_dir: { type: "string" },
        pr_id: { type: "string" },
        stage: { type: "string" },
        message: { type: "string" },
        vcs_config: { type: "object" },
      },
    },
  },
  {
    name: "vcs_post_pr_comment",
    description: "Post a structured review or verification verdict comment onto a Pull Request.",
    inputSchema: {
      type: "object",
      required: ["pr_id", "comment"],
      properties: {
        root_dir: { type: "string" },
        pr_id: { type: "string" },
        comment: { type: "object" },
        vcs_config: { type: "object" },
      },
    },
  },
  {
    name: "vcs_record_pr_approval",
    description: "Record a gate approval on a Pull Request.",
    inputSchema: {
      type: "object",
      required: ["pr_id", "gate_id", "actor"],
      properties: {
        root_dir: { type: "string" },
        pr_id: { type: "string" },
        gate_id: { type: "string" },
        actor: { type: "string" },
        notes: { type: "string" },
        vcs_config: { type: "object" },
      },
    },
  },
  {
    name: "vcs_merge_pr",
    description: "Merge an approved change PR branch into its base branch and record the merge commit SHA.",
    inputSchema: {
      type: "object",
      required: ["pr_id", "actor"],
      properties: {
        root_dir: { type: "string" },
        pr_id: { type: "string" },
        actor: { type: "string" },
        notes: { type: "string" },
        caller_root_dir: { type: "string", description: "The checkout of the person, when root_dir is a worktree. Its record of data loads is read." },
        vcs_config: { type: "object" },
      },
    },
  },
  {
    name: "vcs_list_prs",
    description: "List all tracked Pull Requests in the repository.",
    inputSchema: {
      type: "object",
      properties: {
        root_dir: { type: "string" },
        prs_dir: { type: "string" },
      },
    },
  },
];

function handleToolCall(name: string, args: Record<string, unknown>): { isError?: boolean; content: Array<{ type: "text"; text: string }> } {
  const rootDir = typeof args.root_dir === "string" && args.root_dir.trim()
    ? path.resolve(args.root_dir)
    : process.cwd();
  const vcsCfg = (args.vcs_config ?? {}) as Partial<VcsConfig>;
  const adapter = new LocalGitVcsAdapter({ ...vcsCfg, provider: "local-git" });
  const prsDir = vcsCfg.prs_dir ?? ".sdd/prs";
  // Whoever is started by the Factory has this. It can neither approve its own work nor merge it
  if (process.env[AGENT_ROLE_ENV] && (name === "vcs_record_pr_approval" || name === "vcs_merge_pr")) {
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `'${name}' is not available to agents of the Factory: a person approves and merges.` }) }] };
  }

  try {
    if (name === "vcs_ensure_change_pr") {
      const pr = adapter.ensureChangePr({
        rootDir,
        initiativeId: String(args.initiative_id),
        title: String(args.title),
        body: typeof args.body === "string" ? args.body : undefined,
      });
      return { content: [{ type: "text", text: JSON.stringify(pr, null, 2) }] };
    }

    if (name === "vcs_commit_stage") {
      const pr = readPullRequest(rootDir, String(args.pr_id), prsDir);
      if (!pr) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `PR '${args.pr_id}' not found` }) }] };
      }
      const sha = adapter.commitStage({
        rootDir,
        pr,
        stage: String(args.stage),
        message: String(args.message),
        actionId: typeof args.action_id === "string" ? args.action_id : undefined,
      });
      return { content: [{ type: "text", text: JSON.stringify({ commit_sha: sha }) }] };
    }

    if (name === "vcs_post_pr_comment") {
      const pr = readPullRequest(rootDir, String(args.pr_id), prsDir);
      if (!pr) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `PR '${args.pr_id}' not found` }) }] };
      }
      const updated = adapter.postComment({
        rootDir,
        pr,
        comment: args.comment as Omit<PullRequestComment, "id" | "created_at">,
        actionId: typeof args.action_id === "string" ? args.action_id : undefined,
      });
      return { content: [{ type: "text", text: JSON.stringify(updated, null, 2) }] };
    }

    if (name === "vcs_record_pr_approval") {
      if (typeof args.gate_id !== "string" || !args.gate_id.trim()) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "Refused PR approval: gate_id must be a non-empty string." }) }] };
      }
      const rawActor = typeof args.actor === "string" ? args.actor.trim() : "";
      if (!rawActor || /^(?:undefined|null)$/i.test(rawActor)) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "Refused PR approval: actor must be a non-empty human identifier (not missing, null, or undefined)." }) }] };
      }
      const pr = readPullRequest(rootDir, String(args.pr_id), prsDir);
      if (!pr) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `PR '${args.pr_id}' not found` }) }] };
      }
      const gateId = args.gate_id.trim();
      if (gateId === "gate_6_promote" && !isValidHumanActor(rawActor)) {
        const policy = evaluateProtectedChangePolicy(rootDir, { baseRef: pr.base_branch, candidate: `refs/heads/${pr.branch}`, callerRootDir: rootDir });
        if (policy.protected) {
          return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "Refused PR approval: actor must be a non-empty human identifier (not autonomous) for protected changes." }) }] };
        }
      }
      const updated = adapter.recordApproval({
        rootDir,
        pr,
        gateId,
        actor: rawActor,
        notes: typeof args.notes === "string" ? args.notes : undefined,
        actionId: typeof args.action_id === "string" ? args.action_id : undefined,
      });
      return { content: [{ type: "text", text: JSON.stringify(updated, null, 2) }] };
    }

    if (name === "vcs_merge_pr") {
      const rawActor = typeof args.actor === "string" ? args.actor.trim() : "";
      if (!rawActor || /^(?:undefined|null)$/i.test(rawActor)) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "Refused PR merge: actor must be a non-empty human identifier (not missing, null, or undefined)." }) }] };
      }
      const pr = readPullRequest(rootDir, String(args.pr_id), prsDir);
      if (!pr) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `PR '${args.pr_id}' not found` }) }] };
      }
      if (isAutonomousActor(rawActor)) {
        const policy = evaluateProtectedChangePolicy(rootDir, { baseRef: pr.base_branch, candidate: `refs/heads/${pr.branch}`, callerRootDir: rootDir });
        if (policy.protected) {
          return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "Refused PR merge: actor must be a non-empty human identifier (not autonomous) for protected changes." }) }] };
        }
      }
      const merged = adapter.mergePr({
        ...(typeof args.caller_root_dir === "string" && args.caller_root_dir.trim() ? { callerRootDir: path.resolve(args.caller_root_dir) } : {}),
        rootDir,
        pr,
        actor: rawActor,
        notes: typeof args.notes === "string" ? args.notes : undefined,
        actionId: typeof args.action_id === "string" ? args.action_id : undefined,
      });
      return { content: [{ type: "text", text: JSON.stringify(merged, null, 2) }] };
    }

    if (name === "vcs_list_prs") {
      const list = listPullRequests(rootDir, typeof args.prs_dir === "string" ? args.prs_dir : prsDir);
      return { content: [{ type: "text", text: JSON.stringify({ pull_requests: list }, null, 2) }] };
    }

    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool '${name}'` }) }] };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
    };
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
        serverInfo: { name: "sdd-git-pr-mcp", version: "0.1.0" },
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
