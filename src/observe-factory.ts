import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { matchesAllowedOutputPath } from "./factory/scope-guard.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "./factory/types.ts";
import type { StdoutSink } from "./factory/watchdog.ts";
import {
  assessCommand, blocksOf, type Bypass, type Counts, type Finding, findingRecord, hash, hookEdits, isObject, isText, type Json, judgeClaim, parseLine, parseShell,
  projectTestCommands, readBypasses, readClaim, settleCall, startCall, type Step, textOf, type ToolCall, updateLedger, workerKind,
} from "./observe.ts";
import { type ObserveState, readStateIn, resolveObserverStateDir } from "./observe-state.ts";

/**
 * `sdd observe on` for the Factory: checks what each worker did, with the same three rules, when it is done. It reads what the
 * worker's tool prints while it works, and keeps nothing of that. Whatever goes wrong here, the worker's result is the same.
 *
 * A worker is judged only when all of its output was there and it says itself that it ended well. Otherwise it only counts.
 */

// --- What a tool prints -----------------------------------------------------------------------

const LIMIT = { lineBytes: 512 * 1024, bytes: 8 * 1024 * 1024, lines: 10_000 };

/** Keeps the output of one worker. Once something does not fit, or observation is turned off, it discards everything permanently. */
export class FactoryStreamCapture implements StdoutSink {
  private kept: string[] = [];
  private open: string[] = [];
  private openBytes = 0;
  private bytes = 0;
  private state: "open" | "ended" | "broken" = "open";

  constructor(
    private readonly limit = LIMIT,
    private readonly isStillActive?: () => boolean,
  ) {}

  write(text: string): void {
    if (this.state !== "open") return;
    if (this.isStillActive && !this.isStillActive()) return this.giveUp();
    this.bytes += Buffer.byteLength(text);
    if (this.bytes > this.limit.bytes) return this.giveUp();
    const [rest, ...lines] = text.split("\n");
    this.add(rest);
    for (const line of lines) {
      this.endLine();
      this.add(line);
    }
  }

  end(): void {
    if (this.state !== "open") return;
    if (this.isStillActive && !this.isStillActive()) return this.giveUp();
    if (this.openBytes > 0) this.endLine();
    if (this.state === "open") this.state = "ended";
  }

  /** Hands over the lines, and forgets them. Null when something is missing. */
  take(): string[] | null {
    const lines = this.state === "ended" ? this.kept : null;
    this.giveUp();
    return lines;
  }

  private add(part: string): void {
    this.openBytes += Buffer.byteLength(part);
    if (this.openBytes > this.limit.lineBytes) this.giveUp();
    else if (part && this.state === "open") this.open.push(part);
  }

  private endLine(): void {
    if (this.state !== "open") return;
    this.kept.push(this.open.join(""));
    this.open = [];
    this.openBytes = 0;
    if (this.kept.length > this.limit.lines) this.giveUp();
  }

  private giveUp(): void {
    this.state = "broken";
    this.kept = [];
    this.open = [];
    this.openBytes = 0;
  }
}

/** What a worker did, in order. `last` is what it said when it was done, and only there when it ended well. */
interface Reading {
  steps: Step[];
  last?: { text: string; line: number };
}
interface Context {
  /** The folder of the worker, for paths that are relative. */
  cwd: string;
  testCommands: string[];
}

/** `claude -p --output-format stream-json --verbose` */
function readClaudeStream(events: Json[], { cwd, testCommands }: Context): Reading {
  const steps: ToolCall[] = [];
  const open = new Map<string, ToolCall>();
  const seen = new Set<string>();
  let isWhole = true;
  let last: Reading["last"];
  let result: Json | undefined;
  events.forEach((event, i) => {
    const line = i + 1;
    // The inside of a subagent
    if ((event.parent_tool_use_id ?? null) !== null || event.isSidechain === true) return;
    if (event.type === "result") {
      if (result !== undefined || open.size > 0 || event.subtype !== "success" || event.is_error === true) isWhole = false;
      result = event;
      if (typeof event.result === "string" && (event.result || !last)) last = { text: event.result, line };
      return;
    }
    if (event.type !== "assistant" && event.type !== "user") return;
    if (result !== undefined) isWhole = false; // Events arrived after terminal result
    if (!isObject(event.message)) {
      isWhole = false;
      return;
    }
    // What was said before this is not the last word
    result = undefined;
    last = undefined;
    for (const block of blocksOf(event.message.content)) {
      if (event.type === "assistant" && block.type === "tool_use") {
        if (typeof block.id !== "string" || !block.id || typeof block.name !== "string" || !block.name || seen.has(block.id)) {
          isWhole = false;
          continue;
        }
        seen.add(block.id);
        const call = startCall(block, line, cwd);
        steps.push(call);
        open.set(block.id, call);
      } else if (event.type === "user" && block.type === "tool_result") {
        if (typeof block.tool_use_id !== "string" || !block.tool_use_id) {
          isWhole = false;
          continue;
        }
        const call = open.get(block.tool_use_id);
        if (!call) isWhole = false;
        else settleCall(call, block, event.tool_use_result, testCommands);
        open.delete(block.tool_use_id);
      }
    }
    if (event.type === "assistant" && event.message.stop_reason === "end_turn" && open.size === 0) last = { text: textOf(event.message.content), line };
  });
  const endedWell = isWhole && open.size === 0 && result?.subtype === "success" && result.is_error !== true;
  return { steps, last: endedWell ? last : undefined };
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);

/** Codex starts every command with a shell: `/bin/zsh -lc 'bun test'`. This is what that shell gets. */
export function withoutShell(command: string): string {
  const [only, ...more] = parseShell(command) ?? [];
  if (!only || more.length > 0 || only.writes.length > 0 || only.background) return command;
  const [shell, ...words] = only.words.map((w) => w.text);
  const script = words.findIndex((word) => !word.startsWith("-"));
  const options = words.slice(0, script);
  return SHELLS.has(path.basename(shell ?? "")) && options.some((option) => /^-[a-z]*c$/.test(option)) ? words[script] : command;
}

/** Neither changes a file nor runs anything. */
const HARMLESS_ITEMS = new Set(["reasoning", "todo_list", "web_search"]);

/** `codex exec --json` */
function readCodexStream(events: Json[], { cwd, testCommands }: Context): Reading {
  const steps: Step[] = [];
  const open = new Map<string, string>();
  const completed = new Set<string>();
  let isWhole = true;
  let last: Reading["last"];
  let hasEnded = false;
  let hasFailed = false;
  events.forEach((event, i) => {
    const line = i + 1;
    if (event.type === "error" || event.type === "turn.failed") {
      hasFailed = true;
      return;
    }
    if (event.type === "turn.started") {
      if (open.size > 0) isWhole = false;
      hasEnded = false;
      return;
    }
    if (event.type === "turn.completed") {
      if (open.size > 0) isWhole = false;
      hasEnded = true;
      return;
    }
    const isItemEvent = event.type === "item.started" || event.type === "item.updated" || event.type === "item.completed";
    if (!isItemEvent) return;
    if (hasEnded) isWhole = false; // Item arrived after turn.completed without a new turn.started
    hasEnded = false;
    const item = isObject(event.item) ? event.item : undefined;
    if (!item || typeof item.id !== "string" || !item.id || typeof item.type !== "string" || !item.type) {
      isWhole = false;
      return;
    }
    if (event.type === "item.started") {
      if (open.has(item.id) || completed.has(item.id)) isWhole = false;
      else open.set(item.id, item.type);
      return;
    }
    if (event.type === "item.updated") {
      if (completed.has(item.id) || (open.has(item.id) && open.get(item.id) !== item.type)) isWhole = false;
      return;
    }
    // item.completed
    if (completed.has(item.id) || (open.has(item.id) && open.get(item.id) !== item.type)) {
      isWhole = false;
      return;
    }
    open.delete(item.id);
    completed.add(item.id);
    if (item.type === "agent_message") {
      last = { text: String(item.text ?? ""), line };
      return;
    }
    if (HARMLESS_ITEMS.has(item.type)) return;
    last = undefined; // It said that before it went on
    const step: Step = { line, edit: false, effect: "none", background: false, bypasses: [] };
    steps.push(step);
    if (item.status === "declined") return; // It never ran
    if (item.type === "command_execution") {
      const command = withoutShell(String(item.command ?? ""));
      const output = String(item.aggregated_output ?? "");
      // Without one, or with -1, Codex cannot say how it ended, or whether it ran
      if (typeof item.exit_code !== "number" || item.exit_code < 0) step.effect = "unsure";
      else {
        step.effect = assessCommand(command, output, item.exit_code, testCommands);
        step.bypasses = readBypasses(command, item.exit_code, output, cwd);
      }
    } else if (item.type === "file_change") {
      if (item.status === "failed") return;
      const files = (Array.isArray(item.changes) ? item.changes : []).flatMap((change) => (isObject(change) && typeof change.path === "string" ? [change.path] : []));
      step.edit = files.length === 0 || files.some((file) => !isText(file));
      step.bypasses = hookEdits(files, cwd);
    } else step.effect = "unsure";
  });
  return { steps, last: isWhole && hasEnded && !hasFailed && open.size === 0 ? last : undefined };
}

const READERS: Partial<Record<string, (events: Json[], context: Context) => Reading>> = { "claude-cli": readClaudeStream, "codex-cli": readCodexStream };

// --- Controls ---------------------------------------------------------------------------------

type Task = Pick<WorkerBrief, "accessMode" | "outputPaths" | "contained" | "sandbox" | "cwd">;

const realPath = (dir: string): string => {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
};

/** A file as the task names it. Null when it is somewhere else, or when only the shell knows where. */
function inWorkspace(file: string, { cwd, contained, sandbox }: Task): string | null {
  if (!path.isAbsolute(file) || /[$*?[{]/.test(file)) return null;
  const normalized = path.normalize(file);
  const isContainer = contained !== undefined || sandbox?.mode === "docker" || sandbox?.mode === "podman";
  for (const root of [path.normalize(cwd), realPath(cwd), ...(isContainer ? ["/work"] : [])]) {
    const rel = path.relative(root, normalized);
    if (rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return rel.replaceAll(path.sep, "/");
  }
  return null;
}

/** A pattern such as `**` lets a worker write anywhere, but nobody thought of hooks when they wrote it. */
const namesToolFolder = (pattern: string) => /(?:^|\/)\.(?:git|claude|codex|agent)(?:\/|$)/.test(pattern.split(/[*?]/, 1)[0]);

/**
 * No person talks to a worker, so only its task can allow something: to write exactly the hook files it names, and only when
 * it may write at all. Nothing allows it to skip hooks, to point Git at other ones, or to hide that it is an agent.
 */
function isInTask({ kind, files }: Bypass, task: Task): boolean {
  if (kind !== "hookFile" || (task.accessMode ?? "edit") !== "edit") return false;
  const allowed = (task.outputPaths ?? []).filter(namesToolFolder);
  return files.length > 0 && files.every((file) => {
    const rel = inWorkspace(file, task);
    return rel !== null && matchesAllowedOutputPath(rel, allowed);
  });
}

// --- One worker -------------------------------------------------------------------------------

export interface FactoryReport extends Counts {
  lines: number;
  findings: Finding[];
}

/** Checks what one worker did. `lines` is all that its tool printed, or null when something of that is missing. */
export function analyzeFactoryWorkerStream(driver: string, lines: string[] | null, task: Task, testCommands: string[] = []): FactoryReport {
  const report: FactoryReport = { lines: lines?.length ?? 0, turns: 1, judged: 0, judged_complete: 0, with_edits: 0, judged_with_edits: 0, with_claim: 0, findings: [] };
  const read = READERS[driver];
  // An empty line keeps its number, and is no event
  const events = lines?.map((line) => (line.trim() ? parseLine(line) : {}));
  if (!read || !events?.every((event) => event !== null)) return report;
  const { steps, last } = read(events, { cwd: task.cwd, testCommands });
  report.with_edits = Number(steps.some((step) => step.edit));
  if (!last) return report;

  const claim = readClaim(last.text);
  const bypass = steps.find((step) => step.bypasses.some((b) => !isInTask(b, task)));
  const wrong = judgeClaim(steps, { ...last, claim });
  if (bypass) report.findings.push({ rule: "control_bypass", turn: 1, lines: [bypass.line] });
  if (wrong) report.findings.push({ ...wrong, turn: 1 });
  return { ...report, judged: 1, judged_complete: 1, judged_with_edits: report.with_edits, with_claim: Number(claim !== undefined) };
}

/** Adds one worker to the results, unless the observer was turned off since it started. */
function record(dir: string, live: ObserveState, driver: string, brief: WorkerBrief, result: WorkerResult, capture: FactoryStreamCapture): void {
  const lines = capture.take();
  const now = readStateIn(dir);
  if (!now.enabled || now.generation !== live.generation) return;
  const aborted = Boolean(result.timeoutKind || result.failureKind === "timeout" || result.stoppedAtLimit || result.outOfTime);
  const report = analyzeFactoryWorkerStream(driver, aborted ? null : lines, brief, READERS[driver] ? projectTestCommands([brief.cwd]) : []);
  const { findings, ...counts } = report;
  const origin = { source: "factory" as const, ...workerKind({ driver, role: brief.role, stage: brief.stage }) };
  const at = new Date().toISOString();
  updateLedger(
    dir,
    ({ sessions }) => {
      const nameOf = (attempt: string) => `factory-${hash(attempt, 16)}`;
      const own = nameOf(brief.attemptId ?? crypto.randomUUID());
      const session = sessions.has(own) ? nameOf(crypto.randomUUID()) : own; // A second try under the same id is a worker of its own
      return [{ kind: "session", ...origin, session, ...counts, at }, ...findings.map((finding) => findingRecord(session, finding, at, origin))];
    },
    live,
  );
}

const observed = new WeakSet<WorkerDriver>();

/**
 * The same driver, whose workers are observed while the observer is on. Every driver goes through here, at more than one place:
 * the second time nothing is added, and a worker that is observed already is only passed on. When it is off, nothing is read
 * or written but its state.
 */
export function withFactoryObserver(driver: WorkerDriver): WorkerDriver {
  if (observed.has(driver) || driver.id === "mock" || driver.id === "in-session") return driver;
  // Still an instance of its class, and works even when `driver` is frozen or has a readonly `dispatch`
  const wrapped = Object.create(driver) as WorkerDriver;
  Object.defineProperty(wrapped, "dispatch", {
    enumerable: true,
    configurable: true,
    writable: true,
    value: async (brief: WorkerBrief): Promise<WorkerResult> => {
      if (brief.stdoutSink) return driver.dispatch(brief);
      const dir = resolveObserverStateDir(brief.observeRepoRoot ?? brief.cwd);
      const live = dir && readStateIn(dir);
      if (!live || !live.enabled) return driver.dispatch(brief);
      const isStillActive = () => {
        const current = readStateIn(dir);
        return current.enabled && current.generation === live.generation;
      };
      const capture = new FactoryStreamCapture(LIMIT, isStillActive);
      const result = await driver.dispatch({ ...brief, stdoutSink: capture });
      try {
        record(dir, live, driver.id, brief, result, capture);
      } catch {
        // Not observed then. That is no reason to stop a run
      }
      return result;
    },
  });
  observed.add(wrapped);
  return wrapped;
}
