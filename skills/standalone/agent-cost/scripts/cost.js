#!/usr/bin/env bun
// GENERATED STANDALONE SKILL BUNDLE (IMP-022) — DO NOT HAND-EDIT.
// Rebuild & verify with: bun run qa:bundle && bun run qa:bundle:check
// source-sha256: 38c3f9068b7b174b3684c4e99db599c86433b17981fef380b160ff65e4e6975f
// body-sha256: 4d8fc4aecf1a5ba2ea74ee14eb00baa6ac386587a8d2e63fcde6ca9b849303cb
// bun-version: 1.3.14
// @bun

// src/spend/standalone-cli.ts
import os2 from "os";
import path4 from "path";
import { parseArgs } from "util";

// src/spend/sessions.ts
import fs2 from "fs";
import os from "os";
import path3 from "path";

// src/spend/usage.ts
var price = (inputPer1M, outputPer1M, cacheReadPer1M) => ({
  inputPer1M,
  outputPer1M,
  cacheReadPer1M
});
var MODEL_PRICING_PER_1M = {
  "claude-fable-5-2": price(8, 40, 0.2),
  "claude-opus-5-5": price(4, 20, 0.2),
  "claude-opus-5": price(5, 25, 0.5),
  "claude-opus-4-8": price(5, 25, 0.5),
  "claude-opus-4-7": price(5, 25, 0.5),
  "claude-opus-4-6": price(5, 25, 0.5),
  "claude-sonnet-5-5": price(2, 10, 0.1),
  "claude-sonnet-5": price(2, 10, 0.2),
  "claude-sonnet-4-6": price(3, 15, 0.3),
  "claude-haiku-5-5": price(0.1, 0.5, 0.01),
  "claude-haiku-4-5": price(1, 5, 0.1),
  "gpt-6.3-astra": price(8, 40, 0.4),
  "gpt-6.2-sol": price(2, 10, 0.1),
  "gpt-6.1-terra": price(1, 5, 0.05),
  "gpt-6-luna": price(0.1, 0.5, 0.01),
  "gpt-5.4": price(2.5, 15, 0.25),
  "gpt-5.4-mini": price(0.4, 1.6, 0.04),
  o3: price(2, 8, 0.5),
  "gemini-4-carbon": price(4, 20, 0.2),
  "gemini-4-neon": price(3, 15, 0.15),
  "gemini-4-hydrogen": price(1.5, 7.5, 0.075),
  "gemini-helium": price(1.5, 7.5, 0.075),
  "gemini-3.8-flash": price(1.5, 7.5, 0.15),
  "gemini-3.5-flash-lite": price(0.3, 2.5, 0.03),
  "gemini-3.1-pro": price(2, 12, 0.2)
};
var MODEL_ALIASES = {
  fable: "claude-fable-5-2",
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5"
};
var FAMILY_GUESS = [
  [/fable/, "claude-fable-5-2"],
  [/opus/, "claude-opus-5-5"],
  [/sonnet/, "claude-sonnet-5-5"],
  [/haiku/, "claude-haiku-5-5"],
  [/astra/, "gpt-6.3-astra"],
  [/luna|gpt.*mini/, "gpt-6-luna"],
  [/gpt|codex/, "gpt-6.2-sol"],
  [/gemini.*(flash|hydrogen|helium)/, "gemini-helium"],
  [/gemini|antigravity/, "gemini-4-neon"]
];
var UNKNOWN_MODEL_PRICE = price(3, 15, 0.3);
var ZERO_COST_MODELS = new Set(["mock", "deterministic", "human", "dry-run", "offline", ""]);
var projectPricing = {};
function bareModelName(model) {
  return model.replace(/^.*\//, "").replace(/^(?:[a-z-]+\.)?anthropic\./, "").replace(/\[.*\]$/, "").replace(/@.*$/, "").replace(/-v\d+(?::\d+)?$/, "").replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest|preview|low|medium|high|xhigh)$/, "");
}
function lookupModelPricing(model) {
  const name = model.trim().toLowerCase();
  const bare = bareModelName(name);
  const own = projectPricing[name] ?? projectPricing[bare];
  if (own)
    return { pricing: own, known: true };
  if (ZERO_COST_MODELS.has(name) || /^(ollama|local|vllm)\//.test(name))
    return { pricing: price(0, 0, 0), known: true };
  const listed = MODEL_PRICING_PER_1M[MODEL_ALIASES[bare] ?? bare];
  if (listed)
    return { pricing: listed, known: true };
  const family = FAMILY_GUESS.find(([re]) => re.test(name));
  return { pricing: family ? MODEL_PRICING_PER_1M[family[1]] : UNKNOWN_MODEL_PRICE, known: false };
}
var getModelPricing = (model) => lookupModelPricing(model).pricing;
var CLAUDE_CACHE_WRITE = { minutes: 1.25, hour: 2 };
var isClaudeModel = (model) => /claude|^(opus|sonnet|haiku|fable)\b/i.test(model.trim());
function calculateCostUsd(model, usage) {
  if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd)) {
    return Math.round(usage.costUsd * 1e6) / 1e6;
  }
  const p = getModelPricing(model);
  const writes = usage.cacheWriteTokens ?? 0;
  const forAnHour = Math.min(writes, usage.cacheWriteHourTokens ?? 0);
  const factor = isClaudeModel(model) ? CLAUDE_CACHE_WRITE : { minutes: 1, hour: 1 };
  const raw = (usage.inputTokens + (writes - forAnHour) * factor.minutes + forAnHour * factor.hour) / 1e6 * p.inputPer1M + usage.outputTokens / 1e6 * p.outputPer1M + (usage.cacheReadTokens ?? 0) / 1e6 * p.cacheReadPer1M;
  return Math.round(raw * 1e6) / 1e6;
}
function normalizeUsage(model, raw) {
  const inputTokens = Math.max(0, Math.round(raw.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(raw.outputTokens ?? 0));
  const cacheReadTokens = Math.max(0, Math.round(raw.cacheReadTokens ?? 0));
  const cacheWriteTokens = Math.max(0, Math.round(raw.cacheWriteTokens ?? 0));
  const cacheWriteHourTokens = Math.min(cacheWriteTokens, Math.max(0, Math.round(raw.cacheWriteHourTokens ?? 0)));
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const costUsd = calculateCostUsd(raw.model ?? model, {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWriteHourTokens,
    costUsd: raw.costUsd
  });
  return {
    ...raw.model ? { model: raw.model } : {},
    inputTokens,
    outputTokens,
    cacheReadTokens,
    ...cacheWriteTokens > 0 ? { cacheWriteTokens } : {},
    ...cacheWriteHourTokens > 0 ? { cacheWriteHourTokens } : {},
    totalTokens,
    costUsd,
    source: raw.source ?? (totalTokens === 0 ? "offline" : "cli"),
    ...raw.basis ? { basis: raw.basis } : {}
  };
}
var parseObject = (text) => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return;
  }
};

class ClaudeOutput {
  model;
  responses = new Map;
  result;
  lastText;
  planInfo;
  isJson = false;
  constructor(model) {
    this.model = model;
  }
  push(line) {
    if (!line.startsWith("{"))
      return false;
    const event = parseObject(line);
    if (!event)
      return false;
    this.isJson = true;
    if (event.type === "assistant" && event.message?.usage) {
      const { id, usage, model, content } = event.message;
      const seen = this.responses.get(String(id)) ?? { usage, model, chars: 0 };
      for (const block of Array.isArray(content) ? content : []) {
        seen.chars += String(block.text ?? block.thinking ?? (block.input ? JSON.stringify(block.input) : "")).length;
        if (typeof block.text === "string" && block.text.trim())
          this.lastText = block.text;
      }
      this.responses.set(String(id), seen);
      return true;
    }
    if (event.type === "rate_limit_event") {
      this.planInfo = { ...event.rate_limit_info, at: new Date().toISOString() };
      return false;
    }
    if (event.type === "result" || "result" in event || "total_cost_usd" in event || "usage" in event || "output" in event) {
      this.result = event;
      return true;
    }
    return false;
  }
  get text() {
    const { result, output } = this.result ?? {};
    return typeof result === "string" ? result : typeof output === "string" ? output : this.lastText;
  }
  get plan() {
    const { five_hour, seven_day } = this.planInfo?.unifiedWindows ?? {};
    const windows = [{ minutes: 300, window: five_hour }, { minutes: 10080, window: seven_day }].flatMap(({ minutes, window }) => typeof window?.utilization === "number" && typeof window.resetsAt === "number" ? [{ minutes, usedPercent: Math.round(window.utilization * 1000) / 10, resetsAt: new Date(window.resetsAt * 1000).toISOString() }] : []);
    return windows.length > 0 ? { tool: "claude-code", at: this.planInfo?.at, windows } : undefined;
  }
  get planWarning() {
    if (this.planInfo?.status !== "allowed_warning")
      return;
    const fullest = this.plan?.windows.sort((a, b) => b.usedPercent - a.usedPercent)[0];
    const details = fullest ? ` (${Math.round(fullest.usedPercent)}% used, resets ${fullest.resetsAt.slice(0, 16).replace("T", " ")} UTC)` : "";
    return `Your Claude plan is close to its limit${details}. When it is used up, the run stops and can be resumed.`;
  }
  get stoppedAtLimit() {
    return this.result?.subtype === "error_max_budget_usd";
  }
  get usage() {
    return this.finalUsage() ?? this.partialUsage();
  }
  finalUsage() {
    const usage = this.result?.usage ?? this.result?.token_usage;
    if (!this.result || !usage)
      return;
    const cost = [this.result.total_cost_usd, this.result.cost_usd].find((v) => typeof v === "number");
    const models = Object.entries(this.result.modelUsage ?? {});
    const sum = (key) => models.reduce((total, [, m]) => total + Number(m[key] ?? 0), 0);
    const ran = models.sort(([, a], [, b]) => (b.outputTokens ?? 0) - (a.outputTokens ?? 0))[0]?.[0];
    const known = models.length > 0 && sum("inputTokens") + sum("cacheReadInputTokens") + sum("outputTokens") > 0;
    return normalizeUsage(this.model, {
      model: ran,
      inputTokens: known ? sum("inputTokens") : Number(usage.input_tokens ?? usage.prompt_tokens ?? 0),
      outputTokens: known ? sum("outputTokens") : Number(usage.output_tokens ?? usage.completion_tokens ?? 0),
      cacheReadTokens: known ? sum("cacheReadInputTokens") : Number(usage.cache_read_input_tokens ?? usage.cached_tokens ?? 0),
      cacheWriteTokens: known ? sum("cacheCreationInputTokens") : Number(usage.cache_creation_input_tokens ?? 0),
      cacheWriteHourTokens: known ? sum("cacheCreationEphemeral1hInputTokens") : Number(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0),
      costUsd: cost,
      source: "cli",
      basis: cost === undefined ? "calculated" : "reported"
    });
  }
  partialUsage() {
    if (this.responses.size === 0)
      return;
    const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWriteHourTokens: 0 };
    let model;
    for (const { usage, model: ran, chars } of this.responses.values()) {
      model ??= ran;
      total.inputTokens += Number(usage.input_tokens ?? 0);
      total.cacheReadTokens += Number(usage.cache_read_input_tokens ?? 0);
      total.cacheWriteTokens += Number(usage.cache_creation_input_tokens ?? 0);
      total.cacheWriteHourTokens += Number(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0);
      total.outputTokens += Math.max(Number(usage.output_tokens ?? 0), Math.ceil(chars / 4));
    }
    return normalizeUsage(this.model, { model, ...total, source: "estimated", basis: "partial" });
  }
}

// src/factory/concurrency.ts
import crypto from "crypto";
import fs from "fs";
import path from "path";
function runGitSync(args, cwd) {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).trim()
  };
}
function resolveRepoStateDir(rootDir) {
  const envOverride = process.env.SDD_STATE_DIR?.trim();
  if (envOverride) {
    fs.mkdirSync(envOverride, { recursive: true });
    return path.resolve(envOverride);
  }
  const common = runGitSync(["rev-parse", "--git-common-dir"], rootDir);
  if (common.ok && common.stdout) {
    const resolvedGitDir = path.isAbsolute(common.stdout) ? common.stdout : path.resolve(rootDir, common.stdout);
    const stateDir = path.join(resolvedGitDir, "sdd-state");
    fs.mkdirSync(stateDir, { recursive: true });
    return stateDir;
  }
  const fallback = path.join(path.resolve(rootDir), ".sdd/.runtime");
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}
function atomicWriteFileSync(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${rand}`);
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath))
        fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

// src/spend/ledger.ts
import path2 from "path";
var spendDir = (rootDir) => path2.join(resolveRepoStateDir(rootDir), "spend");

// src/spend/sessions.ts
var CACHE_FORMAT = 2;
var home = (name, fallback) => process.env[name]?.trim() || path3.join(os.homedir(), fallback);
function* jsonLines(file) {
  for (const line of fs2.readFileSync(file, "utf8").split(`
`)) {
    if (!line.startsWith("{"))
      continue;
    try {
      yield JSON.parse(line);
    } catch {}
  }
}
function readClaudeLog(file) {
  const requests = [];
  const asked = [];
  const seen = new Set;
  let folder = "";
  for (const entry of jsonLines(file)) {
    folder ||= String(entry.cwd ?? "");
    const { message } = entry;
    const session = String(entry.sessionId ?? path3.basename(file, ".jsonl"));
    const isText = typeof message?.content === "string" || Array.isArray(message?.content) && message.content.every((block) => block.type !== "tool_result");
    if (entry.type === "user" && isText && !entry.isMeta && !entry.isSidechain)
      asked.push({ session, at: String(entry.timestamp) });
    if (entry.type !== "assistant" || !message?.usage || message.model === "<synthetic>" || seen.has(message.id))
      continue;
    seen.add(message.id);
    const output = new ClaudeOutput(message.model);
    output.push(JSON.stringify({ type: "assistant", message }));
    if (output.usage)
      requests.push({ id: message.id, at: String(entry.timestamp), session, tool: "claude-code", model: message.model, usd: output.usage.costUsd, tokens: output.usage.totalTokens });
  }
  return { folder, requests, asked };
}
function readCodexLog(file) {
  const requests = [];
  const asked = [];
  const session = path3.basename(file, ".jsonl");
  let folder = "";
  let model = "codex";
  let before = {};
  let plan;
  for (const { type, payload, timestamp } of jsonLines(file)) {
    if (type === "session_meta")
      folder = String(payload?.cwd ?? "");
    if (type === "turn_context" && payload?.model)
      model = String(payload.model);
    if (payload?.type === "task_started")
      asked.push({ session, at: String(timestamp) });
    if (payload?.type !== "token_count")
      continue;
    const windows = [payload.rate_limits?.primary, payload.rate_limits?.secondary].filter((w) => typeof w?.used_percent === "number");
    if (windows.length > 0) {
      plan = {
        tool: "codex",
        at: String(timestamp),
        windows: windows.map((w) => ({ minutes: Number(w.window_minutes), usedPercent: w.used_percent, resetsAt: new Date(Number(w.resets_at) * 1000).toISOString() }))
      };
    }
    const total = payload.info?.total_token_usage;
    if (!total || total.total_tokens === before.total_tokens)
      continue;
    const since = (name) => Math.max(0, Number(total[name] ?? 0) - Number(before[name] ?? 0));
    const cached = since("cached_input_tokens");
    const usage = normalizeUsage(model, { inputTokens: since("input_tokens") - cached, cacheReadTokens: cached, outputTokens: since("output_tokens"), source: "cli" });
    requests.push({ id: `${timestamp}|${total.total_tokens}`, at: String(timestamp), session, tool: "codex", model, usd: usage.costUsd, tokens: usage.totalTokens });
    before = total;
  }
  return { folder, requests, asked, ...plan ? { plan } : {} };
}
function foldersOf(rootDir) {
  const list = Bun.spawnSync(["git", "worktree", "list", "--porcelain"], { cwd: rootDir, stdout: "pipe", stderr: "ignore" });
  const folders = list.exitCode === 0 ? [...list.stdout.toString().matchAll(/^worktree (.+)$/gm)].map((m) => m[1]) : [];
  return folders.length > 0 ? folders : [path3.resolve(rootDir)];
}
var isInside = (folder, parent) => folder === parent || folder.startsWith(`${parent}${path3.sep}`);
function logFiles(folders, sinceMs) {
  const found = [];
  const visit = (dir, read, depth) => {
    let entries = [];
    try {
      entries = fs2.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path3.join(dir, entry.name);
      if (entry.isDirectory() && depth > 0)
        visit(full, read, depth - 1);
      if (!entry.isFile() || !entry.name.endsWith(".jsonl"))
        continue;
      const { size, mtimeMs } = fs2.statSync(full);
      if (mtimeMs >= sinceMs)
        found.push({ file: full, size, mtimeMs, read });
    }
  };
  const claude = path3.join(home("CLAUDE_CONFIG_DIR", ".claude"), "projects");
  const names = folders?.map((f) => f.replace(/[^a-zA-Z0-9]/g, "-"));
  if (fs2.existsSync(claude)) {
    for (const name of fs2.readdirSync(claude))
      if (!names || names.some((n) => name === n || name.startsWith(`${n}-`)))
        visit(path3.join(claude, name), readClaudeLog, 3);
  }
  visit(path3.join(home("CODEX_HOME", ".codex"), "sessions"), readCodexLog, 3);
  return found;
}
var lastRead = new Map;
function readSessions(rootDir, since, options = {}) {
  const key = `${options.everywhere ? "*" : rootDir}|${since.toISOString().slice(0, 10)}`;
  const last = lastRead.get(key);
  if (last && Date.now() - last.at < (options.maxAgeMs ?? 0))
    return last.sessions;
  const sessions = readLogs(rootDir, since, options);
  lastRead.set(key, { at: Date.now(), sessions });
  return sessions;
}
function toSteps(requests, asked) {
  const starts = new Map;
  for (const { session, at } of asked)
    starts.set(session, [...starts.get(session) ?? [], at]);
  for (const times of starts.values())
    times.sort();
  const steps = new Map;
  for (const r of requests) {
    const start = starts.get(r.session)?.findLast((at) => at <= r.at) ?? "";
    const key = `${r.session}|${start}`;
    const step = steps.get(key) ?? { at: start || r.at, session: r.session, tool: r.tool, model: r.model, usd: 0, requests: 0, most: 0 };
    step.usd += r.usd;
    step.requests++;
    if (r.usd > step.most)
      Object.assign(step, { most: r.usd, model: r.model });
    steps.set(key, step);
  }
  return [...steps.values()].map(({ most, ...step }) => step).sort((a, b) => a.at.localeCompare(b.at));
}
function readLogs(rootDir, since, { everywhere, cacheFile: ownCache }) {
  const folders = everywhere ? undefined : foldersOf(rootDir);
  const cacheFile = ownCache ?? path3.join(spendDir(rootDir), "sessions-cache.json");
  let cache = {};
  try {
    const kept = JSON.parse(fs2.readFileSync(cacheFile, "utf8"));
    if (kept.format === CACHE_FORMAT && kept.logs)
      cache = kept.logs;
  } catch {}
  const next = everywhere ? {} : { ...Object.fromEntries(Object.entries(cache).filter(([file]) => fs2.existsSync(file))) };
  const used = [];
  let changed = false;
  for (const { file, size, mtimeMs, read } of logFiles(folders, since.getTime())) {
    const known = cache[file];
    if (known?.size === size && known.mtimeMs === mtimeMs)
      next[file] = known;
    else {
      next[file] = { size, mtimeMs, summary: read(file) };
      changed = true;
    }
    used.push(next[file].summary);
  }
  if (changed) {
    try {
      atomicWriteFileSync(cacheFile, JSON.stringify({ format: CACHE_FORMAT, logs: next }));
    } catch {}
  }
  const from = since.toISOString();
  const here = used.filter(({ folder }) => !folders || folders.some((f) => isInside(folder, f)));
  const requests = [...new Map(here.flatMap((s) => s.requests).map((r) => [r.id, r])).values()].filter((r) => r.at >= from);
  return {
    requests,
    steps: toSteps(requests, here.flatMap((s) => s.asked)),
    plan: used.flatMap(({ plan }) => plan ? [plan] : []).sort((a, b) => a.at.localeCompare(b.at)).at(-1)
  };
}

// src/spend/steps.ts
var SIZES = ["small", "medium", "large"];
var ENOUGH_STEPS = 20;
var DAYS = 60;
var RUNS = 5000;
var at = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
var cents = (usd) => Math.round(usd * 100) / 100;
function parseSizes(raw) {
  const plan = { small: 0, medium: 0, large: 0 };
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [name, count = "1"] = part.split("=").map((s) => s.trim());
    if (!SIZES.includes(name) || !/^\d{1,4}$/.test(count))
      throw new Error(`Expected sizes like small=3,medium=1,large=2 and not '${part}'.`);
    plan[name] += Number(count);
  }
  if (SIZES.every((size) => plan[size] === 0))
    throw new Error("Name at least one step, for example medium=2.");
  return plan;
}
function onModel(step, model) {
  if (!model || step.model === model)
    return step.usd;
  return step.usd * lookupModelPricing(model).pricing.inputPer1M / (lookupModelPricing(step.model).pricing.inputPer1M || 1);
}
function estimateSteps(plan, here, everywhere, options = {}) {
  const paid = (steps2) => steps2.filter((s) => s.usd > 0);
  const own = paid(here);
  const enough = own.length >= ENOUGH_STEPS;
  const steps = enough ? own : paid(everywhere());
  const sorted = steps.map((s) => onModel(s, options.model)).sort((a, b) => a - b);
  const third = (i) => sorted.slice(Math.floor(i * sorted.length / 3), Math.floor((i + 1) * sorted.length / 3));
  const bySize = Object.fromEntries(SIZES.map((size, i) => [size, third(i)]));
  let state = 1;
  const next = () => (state = state * 48271 % 2147483647) / 2147483647;
  const totals = Array.from({ length: RUNS }, () => SIZES.reduce((sum, size) => {
    for (let i = 0;i < plan[size]; i++)
      sum += bySize[size][Math.floor(next() * bySize[size].length)] ?? 0;
    return sum;
  }, 0)).sort((a, b) => a - b);
  return {
    plan,
    likelyUsd: cents(at(totals, 0.5)),
    planForUsd: cents(at(totals, 0.8)),
    highUsd: cents(at(totals, 0.95)),
    sizes: Object.fromEntries(SIZES.map((size) => [size, { from: cents(bySize[size][0] ?? 0), middle: cents(at(bySize[size], 0.5)), to: cents(bySize[size].at(-1) ?? 0) }])),
    basis: { steps: steps.length, where: enough ? "this repository" : "all projects on this machine", days: options.days ?? DAYS, ...options.model ? { model: options.model } : {}, confidence: enough ? "normal" : "low" }
  };
}
function currentSession({ requests, steps }) {
  const last = [...requests].sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  if (!last)
    return;
  const own = requests.filter((r) => r.session === last.session).sort((a, b) => a.at.localeCompare(b.at));
  const recent = own.slice(-10);
  return {
    tool: last.tool,
    model: last.model,
    usd: cents(own.reduce((sum, r) => sum + r.usd, 0)),
    requests: own.length,
    steps: steps.filter((s) => s.session === last.session).length,
    conversationTokens: last.tokens,
    perRequestUsd: Math.round(recent.reduce((sum, r) => sum + r.usd, 0) / recent.length * 1000) / 1000
  };
}
var usd = (n) => `$${n.toFixed(2)}`;
function formatStepsEstimate(e) {
  const { basis } = e;
  if (basis.steps === 0)
    return "No estimate: there are no logs of earlier sessions on this machine. Say so instead of naming a price.";
  return [
    `Estimate for ${SIZES.filter((size) => e.plan[size] > 0).map((size) => `${e.plan[size]} ${size}`).join(", ")} step(s)${basis.model ? ` on ${basis.model}` : ""}, at list prices`,
    `  Likely         ${usd(e.likelyUsd)}`,
    `  Plan for       ${usd(e.planForUsd)}   4 of 5 times it cost less`,
    `  Could reach    ${usd(e.highUsd)}   1 in 20 times it cost more`,
    `  Based on       ${basis.steps} earlier steps in ${basis.where}, last ${basis.days} days`,
    ...SIZES.map((size) => `    ${size.padEnd(7)} ${usd(e.sizes[size].from)} to ${usd(e.sizes[size].to)}, the middle one ${usd(e.sizes[size].middle)}`),
    ...basis.confidence === "low" ? ["  LOW CONFIDENCE too few steps in this repository to compare with"] : []
  ].join(`
`);
}
function formatSessionNow(s) {
  if (!s)
    return "No session log found for this repository.";
  return [
    `Latest session in this repository (${s.tool}, ${s.model})`,
    `  Cost so far    ${usd(s.usd)} at list prices, ${s.steps} step(s), ${s.requests} requests`,
    `  Conversation   ${s.conversationTokens.toLocaleString("en-US")} tokens, read again with every request`,
    `  Each request   about $${s.perRequestUsd.toFixed(3)} at the moment. A new session starts small again`
  ].join(`
`);
}
function runStepsCommand(what, { rootDir, sizes, model, days = DAYS, json, cacheFile }) {
  const since = new Date(Date.now() - days * 86400000);
  const here = readSessions(rootDir, since, { cacheFile });
  if (what === "now") {
    const now = currentSession(here);
    return json ? JSON.stringify(now ?? null, null, 2) : formatSessionNow(now);
  }
  const estimate = estimateSteps(parseSizes(sizes ?? "medium=1"), here.steps, () => readSessions(rootDir, since, { everywhere: true, cacheFile }).steps, { model, days });
  return json ? JSON.stringify(estimate, null, 2) : formatStepsEstimate(estimate);
}

// src/spend/standalone-cli.ts
var HELP = `What work with a coding agent costs, from the logs Claude Code and Codex keep on this machine.

  bun cost.js steps --sizes small=3,medium=1,large=2   what the next steps will cost
  bun cost.js now                                      what the current session has cost, and each further request

  --root <dir>    the repository (default: this folder)
  --model <name>  estimate for another model, for example claude-sonnet-5-5
  --days <n>      how far to look back (default: 60)
  --json

A step is one request of a person with everything the agent does for it. Small, medium and large are the cheapest, middle
and most expensive third of the steps in the logs. Reads token counts, models and dates; sends nothing anywhere.`;
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { root: { type: "string" }, sizes: { type: "string" }, model: { type: "string" }, days: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } }
  });
  const [command] = positionals;
  if (values.help || !command)
    console.log(HELP);
  else if (command !== "steps" && command !== "now")
    throw new Error(`Unknown command '${command}'. Commands: steps, now.`);
  else {
    const days = values.days === undefined ? undefined : Number(values.days);
    if (days !== undefined && !(days > 0))
      throw new Error(`--days needs a number above 0, not '${values.days}'.`);
    const cacheFile = path4.join(process.env.XDG_CACHE_HOME || path4.join(os2.homedir(), ".cache"), "agent-cost", "sessions.json");
    console.log(runStepsCommand(command, { rootDir: path4.resolve(values.root ?? "."), sizes: values.sizes, model: values.model, days, json: values.json, cacheFile }));
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
