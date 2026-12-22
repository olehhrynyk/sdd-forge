import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeOutput, normalizeUsage } from "../cost-tracker.ts";
import { atomicWriteFileSync } from "../factory/concurrency.ts";
import { spendDir } from "./ledger.ts";

/**
 * What a person's own sessions with Claude Code and Codex in this repository cost. Both tools keep a log of every session
 * on this machine. Only token counts, models and dates are taken from it; no text leaves this file.
 *
 * Factory runs are not in these logs (`--no-session-persistence`, `--ephemeral`), so nothing is counted twice.
 */
export interface SessionRequest {
  /** A forked or resumed session starts with a copy of the old one, so the same request can be in several logs. */
  id: string;
  day: string;
  tool: "claude-code" | "codex";
  model: string;
  usd: number;
  tokens: number;
}

/** How much of a subscription's limits is used, as Codex last reported it. */
export interface PlanLimit {
  tool: "codex";
  at: string;
  windows: Array<{ minutes: number; usedPercent: number; resetsAt: string }>;
}

interface LogSummary {
  folder: string;
  requests: SessionRequest[];
  plan?: PlanLimit;
}
type Cache = Record<string, { size: number; mtimeMs: number; summary: LogSummary }>;
type Json = Record<string, any>;

const home = (name: string, fallback: string) => process.env[name]?.trim() || path.join(os.homedir(), fallback);

function* jsonLines(file: string): Generator<Json> {
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      yield JSON.parse(line);
    } catch {
      // Being written right now
    }
  }
}

function readClaudeLog(file: string): LogSummary {
  const requests: SessionRequest[] = [];
  const seen = new Set<string>();
  let folder = "";
  for (const entry of jsonLines(file)) {
    folder ||= String(entry.cwd ?? "");
    const { message } = entry;
    if (entry.type !== "assistant" || !message?.usage || message.model === "<synthetic>" || seen.has(message.id)) continue;
    seen.add(message.id);
    // The log has the same messages as the live stream
    const output = new ClaudeOutput(message.model);
    output.push(JSON.stringify({ type: "assistant", message }));
    if (output.usage) requests.push({ id: message.id, day: String(entry.timestamp).slice(0, 10), tool: "claude-code", model: message.model, usd: output.usage.costUsd, tokens: output.usage.totalTokens });
  }
  return { folder, requests };
}

function readCodexLog(file: string): LogSummary {
  const requests: SessionRequest[] = [];
  let folder = "";
  let model = "codex";
  let before: Json = {};
  let plan: PlanLimit | undefined;
  for (const { type, payload, timestamp } of jsonLines(file)) {
    if (type === "session_meta") folder = String(payload?.cwd ?? "");
    if (type === "turn_context" && payload?.model) model = String(payload.model);
    if (payload?.type !== "token_count") continue;
    const windows = [payload.rate_limits?.primary, payload.rate_limits?.secondary].filter((w) => typeof w?.used_percent === "number");
    if (windows.length > 0) {
      plan = {
        tool: "codex",
        at: String(timestamp),
        windows: windows.map((w) => ({ minutes: Number(w.window_minutes), usedPercent: w.used_percent, resetsAt: new Date(Number(w.resets_at) * 1000).toISOString() })),
      };
    }
    const total = payload.info?.total_token_usage;
    if (!total || total.total_tokens === before.total_tokens) continue; // Repeated without a new request
    const since = (name: string) => Math.max(0, Number(total[name] ?? 0) - Number(before[name] ?? 0));
    const cached = since("cached_input_tokens");
    const usage = normalizeUsage(model, { inputTokens: since("input_tokens") - cached, cacheReadTokens: cached, outputTokens: since("output_tokens"), source: "cli" });
    requests.push({ id: `${timestamp}|${total.total_tokens}`, day: String(timestamp).slice(0, 10), tool: "codex", model, usd: usage.costUsd, tokens: usage.totalTokens });
    before = total;
  }
  return { folder, requests, ...(plan ? { plan } : {}) };
}

/** The main checkout and every worktree of this repository. */
function foldersOf(rootDir: string): string[] {
  const list = Bun.spawnSync(["git", "worktree", "list", "--porcelain"], { cwd: rootDir, stdout: "pipe", stderr: "ignore" });
  const folders = list.exitCode === 0 ? [...list.stdout.toString().matchAll(/^worktree (.+)$/gm)].map((m) => m[1]) : [];
  return folders.length > 0 ? folders : [path.resolve(rootDir)];
}

const isInside = (folder: string, parent: string) => folder === parent || folder.startsWith(`${parent}${path.sep}`);

function logFiles(folders: string[], sinceMs: number): Array<{ file: string; size: number; mtimeMs: number; read: (file: string) => LogSummary }> {
  const found: ReturnType<typeof logFiles> = [];
  const visit = (dir: string, read: (file: string) => LogSummary, depth: number) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // The tool is not used on this machine
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth > 0) visit(full, read, depth - 1);
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const { size, mtimeMs } = fs.statSync(full);
      if (mtimeMs >= sinceMs) found.push({ file: full, size, mtimeMs, read });
    }
  };
  // Claude Code names the folder of a project after its path
  const claude = path.join(home("CLAUDE_CONFIG_DIR", ".claude"), "projects");
  const names = folders.map((f) => f.replace(/[^a-zA-Z0-9]/g, "-"));
  if (fs.existsSync(claude)) {
    for (const name of fs.readdirSync(claude)) if (names.some((n) => name === n || name.startsWith(`${n}-`))) visit(path.join(claude, name), readClaudeLog, 3);
  }
  visit(path.join(home("CODEX_HOME", ".codex"), "sessions"), readCodexLog, 3);
  return found;
}

type Sessions = { requests: SessionRequest[]; plan?: PlanLimit };
const lastRead = new Map<string, { at: number; sessions: Sessions }>();

/** `maxAgeMs`: how old an answer may be. A screen that refreshes every second does not need new ones each time. */
export function readSessions(rootDir: string, since: Date, maxAgeMs = 0): Sessions {
  const key = `${rootDir}|${since.toISOString().slice(0, 10)}`;
  const last = lastRead.get(key);
  if (last && Date.now() - last.at < maxAgeMs) return last.sessions;
  const sessions = readLogs(rootDir, since);
  lastRead.set(key, { at: Date.now(), sessions });
  return sessions;
}

function readLogs(rootDir: string, since: Date): Sessions {
  const folders = foldersOf(rootDir);
  const cacheFile = path.join(spendDir(rootDir), "sessions-cache.json");
  let cache: Cache = {};
  try {
    cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  } catch {
    // First time
  }
  const next: Cache = {};
  let changed = false;
  for (const { file, size, mtimeMs, read } of logFiles(folders, since.getTime())) {
    const known = cache[file];
    if (known?.size === size && known.mtimeMs === mtimeMs) next[file] = known;
    else {
      next[file] = { size, mtimeMs, summary: read(file) };
      changed = true;
    }
  }
  if (changed) {
    try {
      atomicWriteFileSync(cacheFile, JSON.stringify(next));
    } catch {
      // Only slower next time
    }
  }
  const summaries = Object.values(next).map((entry) => entry.summary);
  const from = since.toISOString().slice(0, 10);
  const here = summaries.filter(({ folder }) => folders.some((f) => isInside(folder, f))).flatMap(({ requests }) => requests);
  return {
    requests: [...new Map(here.map((r) => [r.id, r])).values()].filter((r) => r.day >= from),
    // The limit belongs to the account, whatever folder it was used in
    plan: summaries.flatMap(({ plan }) => (plan ? [plan] : [])).sort((a, b) => a.at.localeCompare(b.at)).at(-1),
  };
}
