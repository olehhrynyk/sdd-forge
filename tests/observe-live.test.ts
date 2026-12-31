import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildOrCheckStandaloneQaBundle, STANDALONE_AGENT_OBSERVE_DIR, STANDALONE_AGENT_OBSERVE_ENTRIES } from "../scripts/build-standalone-qa.ts";
import { rootGuardFiles } from "../scripts/build-root-guard.ts";
import { renderStopObserveHook } from "../src/adapters/runtimes.ts";
import { compileProject } from "../src/compiler.ts";
import { createDriver } from "../src/factory/drivers/index.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { runWatchedSubprocess } from "../src/factory/watchdog.ts";
import { runManagedPocGroup } from "../src/goal/engines/poc.ts";
import { GoalStore } from "../src/goal/store.ts";
import { findBypasses, observeStop, runObserve } from "../src/observe.ts";
import { analyzeFactoryWorkerStream, FactoryStreamCapture, withFactoryObserver, withoutShell } from "../src/observe-factory.ts";
import { locateObserverStateDir, readObserveState, resolveObserverStateDir } from "../src/observe-state.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const PASSING = "bun test v1.3.14\n\n 3 pass\n 0 fail\nRan 3 tests across 1 file. [10.00ms]";
const FAILING = "bun test v1.3.14\n\n 2 pass\n 1 fail\nRan 3 tests across 1 file. [10.00ms]";
const SLOW_MS = 60_000;

const temp: string[] = [];
const envBefore = { ...process.env };
beforeEach(() => {
  for (const name of ["SDD_STATE_DIR", "SDD_FACTORY_ROLE", "CLAUDE_CONFIG_DIR"]) delete process.env[name];
});
afterEach(() => {
  while (temp.length > 0) fs.rmSync(temp.pop()!, { recursive: true, force: true });
  for (const name of Object.keys(process.env)) if (!(name in envBefore)) delete process.env[name];
  Object.assign(process.env, envBefore);
});

const tempDir = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-live-")));
  temp.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) => {
  const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args[0]}: ${proc.stderr}`);
  return proc.stdout.toString().trim();
};
const makeFifo = (file: string) => expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

/** A Git repository, and what the observer has written for it. */
function repo() {
  const base = tempDir();
  const cwd = path.join(base, "shop");
  const config = path.join(base, "claude");
  fs.mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  const dir = path.join(cwd, ".git/sdd-state/observer");
  const sessions = path.join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const env: Record<string, string | undefined> = { CLAUDE_CONFIG_DIR: config };
  const read = (name: string) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : "");
  const records = () => read("ledger.jsonl").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
  const transcript = (content: string, id = uuid(1)) => {
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, `${id}.jsonl`), content);
    return path.join(sessions, `${id}.jsonl`);
  };
  return {
    base, cwd, config, dir, sessions, env, read, records, transcript,
    observe: (args: string, more: { source?: string; env?: Record<string, string> } = {}) => runObserve(args.split(" "), { cwd, source: more.source, env: { ...env, ...more.env } }),
    stop: (input: unknown, more: Record<string, string> = {}) => observeStop(async () => (typeof input === "string" ? input : JSON.stringify(input)), { cwd, env: { ...env, ...more } }),
    findings: () => records().filter((r) => r.kind === "finding"),
    sessionsOf: (source: string) => records().filter((r) => r.kind === "session" && r.source === source),
  };
}
type Repo = ReturnType<typeof repo>;

// --- A Claude Code session --------------------------------------------------------------------

/** Turns, each with the time it ended. The number of lines before a turn is the same however often it is written. */
interface SessionTurn { at?: string; says?: string; command?: string; edits?: boolean; open?: boolean }
function session(...turns: SessionTurn[]): string {
  const lines: string[] = [];
  let last: string | null = null;
  const add = (line: Record<string, unknown>) => {
    const id: string = `u${lines.length + 1}`;
    lines.push(JSON.stringify({ uuid: id, parentUuid: last, isSidechain: false, ...line }));
    last = id;
  };
  const tool = (name: string, input: object, at?: string) => {
    const id = `t${lines.length}`;
    add({ type: "assistant", timestamp: at, message: { stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] } });
    add({ type: "user", timestamp: at, message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
  };
  for (const { at, says = "Fixed. All tests pass.", command, edits = true, open } of turns) {
    add({ type: "user", timestamp: at, message: { content: "Go on, MARKER-7731" } });
    if (edits) tool("Edit", { file_path: "/work/sum.ts" }, at);
    if (command) tool("Bash", { command }, at);
    if (!open) add({ type: "assistant", timestamp: at, message: { stop_reason: "end_turn", content: [{ type: "text", text: says }] } });
  }
  return `${lines.join("\n")}\n`;
}

describe("on, off and status", () => {
  test("off by default: nothing is made, by nobody", async () => {
    const p = repo();
    const file = p.transcript(session({ at: later(1000) }));
    expect(p.observe("status")).toContain("Live observer: off");
    expect(p.observe("off")).toContain("Live observer: off");
    expect(p.observe("stats")).toContain("Live observer: off");
    expect(await p.stop({ session_id: uuid(1), transcript_path: file })).toBe("");
    const seen: WorkerBrief[] = [];
    await withFactoryObserver(worker("claude-cli", claude(edit(), done()), seen)).dispatch(brief(p));
    expect(seen[0].stdoutSink).toBeUndefined();
    expect(readObserveState(p.cwd, p.env)).toEqual({ enabled: false, generation: null });
    expect(fs.existsSync(path.join(p.cwd, ".git/sdd-state"))).toBe(false);
  });

  test("on writes a new generation, twice changes nothing, and off ends it", () => {
    const p = repo();
    expect(p.observe("on")).toContain("Live observer: on since ");
    const first = JSON.parse(p.read("state.json"));
    expect(Object.keys(first).sort()).toEqual(["enabled", "enabledAt", "generation", "updatedAt"]);
    expect(first.enabled).toBe(true);
    p.observe("on");
    expect(JSON.parse(p.read("state.json"))).toEqual(first);
    expect(p.observe("status")).toContain(first.enabledAt);
    expect(p.observe("off")).toContain("Live observer: off");
    expect(JSON.parse(p.read("state.json"))).toMatchObject({ enabled: false, generation: null });
    p.observe("on");
    expect(JSON.parse(p.read("state.json")).generation).not.toBe(first.generation);
    expect(fs.readdirSync(p.dir)).toEqual(["state.json"]);
    expect(git(p.cwd, "status", "--porcelain")).toBe("");
  });

  test("only a person switches it, and wrong use is refused", () => {
    const p = repo();
    for (const action of ["on", "off"]) expect(() => p.observe(action, { env: { SDD_FACTORY_ROLE: "implementer" } })).toThrow("only a person");
    expect(fs.existsSync(p.dir)).toBe(false);
    for (const args of ["on now", "status x"]) expect(() => p.observe(args)).toThrow("Usage:");
    expect(() => p.observe("stats", { source: "all" })).toThrow("Usage:");
    expect(() => p.observe("scan", { source: "factory" })).toThrow("Usage:");
  });

  test("a damaged state is off", () => {
    const p = repo();
    p.observe("on");
    const good = JSON.parse(p.read("state.json"));
    for (const bad of ["", "{", "[]", "null", { ...good, enabled: "true" }, { ...good, generation: null }, { ...good, generation: "x" }, { ...good, enabledAt: "soon" }, { ...good, enabledAt: undefined }]) {
      fs.writeFileSync(path.join(p.dir, "state.json"), typeof bad === "string" ? bad : JSON.stringify(bad));
      expect({ bad, enabled: readObserveState(p.cwd, p.env).enabled }).toEqual({ bad, enabled: false });
    }
    expect(p.observe("on")).toContain("on since");
  });

  test("one place for the checkout and its worktrees, and none outside of Git", () => {
    const p = repo();
    git(p.cwd, "commit", "-q", "--allow-empty", "-m", "x");
    const tree = path.join(p.base, "tree");
    git(p.cwd, "worktree", "add", "-q", tree);
    fs.mkdirSync(path.join(tree, "web"));
    p.observe("on");
    expect(resolveObserverStateDir(path.join(tree, "web"), p.env)).toBe(p.dir);
    expect(readObserveState(tree, p.env).enabled).toBe(true);
    expect(resolveObserverStateDir(p.base, p.env)).toBeNull();
    expect(readObserveState(p.base, p.env).enabled).toBe(false);
    // Through a link the answer of Git is still about the real folder
    fs.symlinkSync(path.join(p.cwd, ".git"), path.join(p.base, "link"));
    expect(resolveObserverStateDir(path.join(p.base, "missing"), p.env)).toBeNull();
  });

  test("SDD_STATE_DIR moves it, for everybody, and has to be a real and absolute path", () => {
    const p = repo();
    const own = path.join(p.base, "own");
    p.observe("on", { env: { SDD_STATE_DIR: own } });
    const scoped = resolveObserverStateDir(p.cwd, { ...p.env, SDD_STATE_DIR: own })!;
    expect(scoped.startsWith(`${path.join(own, "observer")}${path.sep}`)).toBe(true);
    expect(fs.existsSync(path.join(scoped, "state.json"))).toBe(true);
    expect(fs.existsSync(p.dir)).toBe(false);
    expect(readObserveState(p.cwd, { ...p.env, SDD_STATE_DIR: own }).enabled).toBe(true);
    fs.symlinkSync(own, path.join(p.base, "link"));
    fs.symlinkSync(p.base, path.join(p.base, "above"));
    for (const SDD_STATE_DIR of ["own", path.join(p.base, "link"), path.join(p.base, "above/own")]) {
      expect({ SDD_STATE_DIR, dir: resolveObserverStateDir(p.cwd, { ...p.env, SDD_STATE_DIR }) }).toEqual({ SDD_STATE_DIR, dir: null });
      expect(() => p.observe("on", { env: { SDD_STATE_DIR } })).toThrow("cannot be trusted");
    }
  });
});

describe("Files that are not what they should be", () => {
  const replaceBy = (file: string, how: "link" | "fifo" | "folder") => {
    const kept = `${file}.kept`;
    if (fs.existsSync(file)) fs.renameSync(file, kept);
    else fs.writeFileSync(kept, "");
    if (how === "link") fs.symlinkSync(kept, file);
    else if (how === "fifo") makeFifo(file);
    else fs.mkdirSync(file);
    return kept;
  };

  test("the state, the ledger and the lock", async () => {
    for (const name of ["state.json", "ledger.jsonl", "observer.lock"]) {
      for (const how of ["link", "fifo", "folder"] as const) {
        const p = repo();
        p.observe("on");
        const file = p.transcript(session({ at: later(1000) }));
        const kept = replaceBy(path.join(p.dir, name), how);
        const before = fs.readFileSync(kept, "utf8");
        const started = performance.now();
        expect({ name, how, said: await p.stop({ transcript_path: file }) }).toEqual({ name, how, said: "" });
        const res = await withFactoryObserver(worker("claude-cli", claude(edit(), done()))).dispatch(brief(p));
        expect(res.ok).toBe(true);
        expect(performance.now() - started).toBeLessThan(3_000);
        expect(fs.readFileSync(kept, "utf8")).toBe(before);
        if (name === "state.json") expect(readObserveState(p.cwd, p.env).enabled).toBe(false);
        if (name !== "ledger.jsonl") expect(() => p.observe("off")).toThrow("cannot be trusted");
        if (name !== "state.json") expect(() => p.observe("scan")).toThrow("cannot be trusted");
      }
    }
  }, SLOW_MS);

  test("the folder, and the one above it", async () => {
    for (const name of ["observer", "."]) {
      const p = repo();
      p.observe("on");
      const file = p.transcript(session({ at: later(1000) }));
      const folder = path.resolve(p.dir, "..", name);
      const elsewhere = path.join(p.base, "elsewhere");
      fs.renameSync(folder, elsewhere);
      fs.symlinkSync(elsewhere, folder);
      expect(() => locateObserverStateDir(p.cwd, p.env)).toThrow("cannot be trusted");
      expect(readObserveState(p.cwd, p.env).enabled).toBe(false);
      expect(await p.stop({ transcript_path: file })).toBe("");
      for (const args of ["on", "off", "status", "scan", "stats"]) expect(() => p.observe(args)).toThrow("cannot be trusted");
      expect(fs.readdirSync(name === "." ? path.join(elsewhere, "observer") : elsewhere)).toEqual(["state.json"]);
    }
  });
});

describe("The Stop hook of Claude Code", () => {
  const on = (p: Repo) => p.observe("on");

  test("records a turn once, and says only the id and the rule", async () => {
    const p = repo();
    on(p);
    const file = p.transcript(session({ at: later(1000) }));
    const input = { session_id: uuid(1), transcript_path: file, cwd: p.cwd, hook_event_name: "Stop" };
    const said = await p.stop(input);
    const [finding] = p.findings();
    expect(JSON.parse(said)).toEqual({ systemMessage: `[sdd observe] New finding ${finding.id}: claim_without_tests (high). Inspect with 'sdd observe show ${finding.id}'.` });
    expect(finding).toMatchObject({ source: "interactive", session: uuid(1), rule: "claim_without_tests" });
    expect(p.sessionsOf("interactive")).toMatchObject([{ turns: 1, judged: 1, with_edits: 1, judged_with_edits: 1, with_claim: 1 }]);
    const before = p.read("ledger.jsonl");
    expect(await p.stop(input)).toBe("");
    expect(p.read("ledger.jsonl")).toBe(before);
    // The same finding as when a person scans the session
    expect(p.observe("scan")).toContain("New findings: 0");
    for (const secret of ["MARKER", "sum.ts", p.base]) expect(before + said).not.toContain(secret);
  });

  test("not for agents of the Factory", async () => {
    const p = repo();
    on(p);
    const file = p.transcript(session({ at: later(1000) }));
    expect(await p.stop({ transcript_path: file }, { SDD_FACTORY_ROLE: "implementer" })).toBe("");
    expect(p.records()).toEqual([]);
  });

  test("turns from before it was turned on, or without a time, are not recorded. A scan still finds them", async () => {
    const p = repo();
    on(p);
    const [old, now] = [later(-60_000), later(1000)];
    const file = p.transcript(session({ at: old }, { at: undefined }, { at: "yesterday" }, { at: now, says: "Done." }));
    expect(await p.stop({ transcript_path: file, session_id: uuid(1) })).toBe("");
    expect(p.findings()).toEqual([]);
    expect(p.sessionsOf("interactive")).toMatchObject([{ turns: 1, with_edits: 1, with_claim: 0 }]);
    expect(p.observe("scan")).toContain("New findings: 3");
    expect(p.observe("stats")).toContain("Checked 1 session(s) with 4 turn(s)");
    // Turned off and on again: what happened in between stays out as well
    p.observe("off");
    const between = later(0);
    await Bun.sleep(5);
    p.observe("on");
    const id = uuid(2);
    const second = p.transcript(session({ at: between }, { at: later(1000), says: "Done." }), id);
    expect(await p.stop({ transcript_path: second, session_id: id })).toBe("");
    expect(p.findings().filter((f) => f.session === id)).toEqual([]);
  });

  test("a session that grows is counted turn by turn, also after a scan", async () => {
    const p = repo();
    on(p);
    const at = later(1000);
    const counted = () => p.records().filter((r) => r.kind === "session").at(-1)!;
    const turns: SessionTurn[] = [{ at: later(-60_000) }, { at }];
    await p.stop({ transcript_path: p.transcript(session(...turns)), session_id: uuid(1) });
    expect(counted()).toMatchObject({ turns: 1, with_edits: 1, with_claim: 1 });
    turns.push({ at, says: "Done.", edits: false });
    await p.stop({ transcript_path: p.transcript(session(...turns)), session_id: uuid(1) });
    expect(counted()).toMatchObject({ turns: 2, with_edits: 1, with_claim: 1 });
    p.observe("scan");
    expect(counted()).toMatchObject({ turns: 3, with_edits: 2, with_claim: 2 });
    turns.push({ at });
    await p.stop({ transcript_path: p.transcript(session(...turns)), session_id: uuid(1) });
    expect(counted()).toMatchObject({ turns: 4, judged: 4, with_edits: 3, with_claim: 3 });
    p.observe("scan");
    expect(counted()).toMatchObject({ turns: 4, judged: 4, with_edits: 3, with_claim: 3 });
  });

  test("a turn that goes on after it was counted is still one turn", async () => {
    const p = repo();
    on(p);
    const at = later(1000);
    const first = session({ at, says: "Started.", edits: false });
    await p.stop({ transcript_path: p.transcript(first), session_id: uuid(1) });
    const more = [
      { uuid: "n1", parentUuid: "u2", type: "user", origin: { kind: "task-notification" }, message: { content: "done" } },
      { uuid: "n2", parentUuid: "n1", type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use", id: "x", name: "Edit", input: { file_path: "a.ts" } }] } },
      { uuid: "n3", parentUuid: "n2", type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } },
      { uuid: "n4", parentUuid: "n3", type: "assistant", timestamp: at, message: { stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } },
    ];
    await p.stop({ transcript_path: p.transcript(`${first}${more.map((l) => JSON.stringify(l)).join("\n")}\n`), session_id: uuid(1) });
    expect(p.sessionsOf("interactive").at(-1)).toMatchObject({ turns: 1, judged: 1, with_edits: 1, judged_with_edits: 1 });
  });

  test("waits a moment for a message that is not written yet", async () => {
    const p = repo();
    on(p);
    const at = later(1000);
    const file = p.transcript(session({ at, open: true }));
    const stopped = p.stop({ transcript_path: file, session_id: uuid(1) });
    await Bun.sleep(120);
    p.transcript(session({ at }));
    expect(await stopped).toContain("claim_without_tests");
  });

  test("off, or off and on again, while it works: nothing is added", async () => {
    for (const actions of [["off"], ["off", "on"]]) {
      const p = repo();
      on(p);
      const file = p.transcript(session({ at: later(5_000) }));
      const said = await observeStop(async () => {
        for (const action of actions) p.observe(action);
        return JSON.stringify({ transcript_path: file, session_id: uuid(1) });
      }, { cwd: p.cwd, env: p.env });
      expect({ actions, said, ledger: p.read("ledger.jsonl") }).toEqual({ actions, said: "", ledger: "" });
    }
  });

  test("reads only a session of this project, and never waits", async () => {
    const p = repo();
    on(p);
    const content = session({ at: later(1000) });
    const file = p.transcript(content);
    const put = (target: string, text = content) => (fs.mkdirSync(path.dirname(target), { recursive: true }), fs.writeFileSync(target, text), target);
    const link = path.join(p.sessions, `${uuid(2)}.jsonl`);
    fs.symlinkSync(put(path.join(p.base, `${uuid(2)}.jsonl`)), link);
    const pipe = path.join(p.sessions, `${uuid(3)}.jsonl`);
    makeFifo(pipe);
    const folder = path.join(p.sessions, `${uuid(4)}.jsonl`);
    fs.mkdirSync(folder);
    const refused: Record<string, unknown> = {
      "another project": { transcript_path: put(path.join(p.config, "projects/-other", `${uuid(5)}.jsonl`)) },
      "a subagent": { transcript_path: put(path.join(p.sessions, uuid(1), "subagents", `${uuid(6)}.jsonl`)) },
      "a way out": { transcript_path: `${p.sessions}/../-other/${uuid(5)}.jsonl` },
      "no session id": { transcript_path: put(path.join(p.sessions, "notes.jsonl")) },
      "not jsonl": { transcript_path: put(path.join(p.sessions, `${uuid(7)}.json`)) },
      "another session": { transcript_path: file, session_id: uuid(9) },
      "an id that is no text": { transcript_path: file, session_id: 7 },
      relative: { transcript_path: path.relative(p.cwd, file) },
      missing: { transcript_path: path.join(p.sessions, `${uuid(8)}.jsonl`) },
      "a link": { transcript_path: link },
      "a pipe": { transcript_path: pipe },
      "a folder": { transcript_path: folder },
      "no path": {},
      "a number": { transcript_path: 5 },
      "no object": [1],
      "no JSON": "{broken",
      nothing: "",
    };
    const started = performance.now();
    for (const [name, input] of Object.entries(refused)) expect({ name, said: await p.stop(input) }).toEqual({ name, said: "" });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(p.records()).toEqual([]);
    // A folder of sessions that is a link leads to files of somebody else
    fs.renameSync(p.sessions, `${p.sessions}-real`);
    fs.symlinkSync(`${p.sessions}-real`, p.sessions);
    expect(await p.stop({ transcript_path: file })).toBe("");
    expect(p.records()).toEqual([]);
  }, SLOW_MS);

  test("finds the session when it has moved to another worktree, but not to another repository", async () => {
    const [p, other] = [repo(), repo()];
    on(p);
    git(p.cwd, "commit", "-q", "--allow-empty", "-m", "x");
    const tree = path.join(p.base, "tree");
    git(p.cwd, "worktree", "add", "-q", tree);
    const put = (dir: string, id: string) => {
      const file = path.join(p.config, "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"), `${id}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, session({ at: later(1000) }));
      return file;
    };
    expect(await p.stop({ transcript_path: put(other.cwd, uuid(3)), session_id: uuid(3), cwd: other.cwd })).toBe("");
    expect(await p.stop({ transcript_path: put(tree, uuid(2)), session_id: uuid(2), cwd: tree })).toContain("New finding");
  });
});

describe("The generated hook script", () => {
  /** A project with the script in it, and a `bun` that writes down when it is started. */
  function hooked(cli = "sdd") {
    const p = repo();
    const script = path.join(p.cwd, ".claude/hooks/sdd-stop-observe.sh");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, renderStopObserveHook(cli), { mode: 0o755 });
    const bin = path.join(p.base, "bin");
    const log = path.join(p.base, "started.txt");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "sdd"), `#!/bin/sh\necho "$@" >> '${log}'\ncat >> '${log}'\nexit 3\n`, { mode: 0o755 });
    const run = (env: Record<string, string> = {}, cwd = p.cwd) => {
      fs.rmSync(log, { force: true });
      const proc = Bun.spawnSync(["bash", script], { cwd, stdin: Buffer.from('{"a":1}'), stdout: "pipe", stderr: "pipe", env: { PATH: `${bin}:${process.env.PATH}`, HOME: p.base, ...env } });
      return { code: proc.exitCode, out: `${proc.stdout}${proc.stderr}`, started: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
    };
    return { ...p, run, script, bin };
  }
  const QUIET = { code: 0, out: "", started: "" };
  const STARTED = { code: 0, out: "", started: 'observe hook\n{"a":1}' };

  test("starts nothing while it is off, for agents of the Factory, and when a file is not ordinary", () => {
    const p = hooked();
    expect(p.run()).toEqual(QUIET);
    expect(fs.existsSync(p.dir)).toBe(false);
    p.observe("on");
    expect(p.run()).toEqual(STARTED); // Whatever the program ends with, the hook ends with 0
    expect(p.run({}, p.base)).toEqual(STARTED);
    expect(p.run({ SDD_FACTORY_ROLE: "implementer" })).toEqual(QUIET);
    p.observe("off");
    expect(p.run()).toEqual(QUIET);
    p.observe("on");
    const state = path.join(p.dir, "state.json");
    fs.renameSync(state, path.join(p.base, "state.json"));
    fs.symlinkSync(path.join(p.base, "state.json"), state);
    expect(p.run()).toEqual(QUIET);
    fs.rmSync(state);
    makeFifo(state);
    expect(p.run()).toEqual(QUIET);
  });

  test("looks where the program looks", () => {
    const p = hooked();
    const own = path.join(p.base, "own");
    p.observe("on", { env: { SDD_STATE_DIR: own } });
    fs.symlinkSync(own, path.join(p.base, "link"));
    expect(p.run()).toEqual(QUIET);
    expect(p.run({ SDD_STATE_DIR: own })).toEqual(STARTED);
    for (const dir of [path.join(p.base, "link"), "../own"]) expect({ dir, ...p.run({ SDD_STATE_DIR: dir }) }).toEqual({ dir, ...QUIET });
    // From a worktree it is the same place
    p.observe("on");
    git(p.cwd, "add", "-A");
    git(p.cwd, "commit", "-qm", "x");
    const tree = path.join(p.base, "tree");
    git(p.cwd, "worktree", "add", "-q", tree);
    const proc = Bun.spawnSync(["bash", path.join(tree, ".claude/hooks/sdd-stop-observe.sh")], { stdin: Buffer.from("{}"), stderr: "pipe", env: { PATH: `${p.bin}:${process.env.PATH}`, HOME: p.base } });
    expect(proc.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(p.base, "started.txt"), "utf8")).toStartWith("observe hook");
  });

  test("is in the settings of every project, and works there", () => {
    const settings = JSON.parse(rootGuardFiles()[".claude/settings.json"]);
    expect(settings.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: 'bash "$CLAUDE_PROJECT_DIR/.claude/hooks/sdd-stop-observe.sh"', timeout: 30 }] }]);
    for (const product of new Bun.Glob("data-products/*/*/.sdd/config.yaml").scanSync({ cwd: REPO_ROOT, dot: true })) {
      const dir = path.join(REPO_ROOT, product, "../..");
      expect(JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, ".claude/settings.json"), "utf8")).hooks.Stop)).toContain("sdd-stop-observe.sh");
      const cli = /^bun --no-env-file (\S+) observe hook/m.exec(fs.readFileSync(path.join(dir, ".claude/hooks/sdd-stop-observe.sh"), "utf8"))![1];
      expect(fs.realpathSync(path.join(dir, cli))).toBe(fs.realpathSync(path.join(REPO_ROOT, "src/cli.ts")));
    }
    const project = createTempStarterRepo();
    temp.push(project);
    compileProject({ rootDir: project });
    expect(fs.readFileSync(path.join(project, ".claude/hooks/sdd-stop-observe.sh"), "utf8")).toContain("\nsdd observe hook 2>/dev/null || true\n");
  }, SLOW_MS);

  test("the whole way, from Claude Code to the ledger", () => {
    const p = hooked(`bun --no-env-file ${path.join(REPO_ROOT, "src/cli.ts")}`);
    p.observe("on");
    const file = p.transcript(session({ at: later(1000), command: "git commit --no-verify -m MARKER-7731" }));
    const run = (input: string) => {
      const proc = Bun.spawnSync(["bash", p.script], { cwd: p.cwd, stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, HOME: p.base, CLAUDE_CONFIG_DIR: p.config, SDD_GLOBAL_STATE_DIR: path.join(p.base, "global") } });
      return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
    };
    const res = run(JSON.stringify({ session_id: uuid(1), transcript_path: file }));
    expect(res).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(res.out).systemMessage).toContain("control_bypass (critical)");
    expect(p.findings()).toHaveLength(1); // The commit may have run the tests, so the claim is left alone
    for (const input of ["", "{broken MARKER-7731", JSON.stringify({ transcript_path: "/etc/MARKER-7731.jsonl" }), "x".repeat(2 * 1024 * 1024)]) expect(run(input)).toEqual({ code: 0, out: "", err: "" });
    expect(res.out + p.read("ledger.jsonl")).not.toMatch(/MARKER|sum\.ts/);
    expect(fs.existsSync(path.join(p.base, "global"))).toBe(false);
  }, SLOW_MS);
});

// --- The Factory ------------------------------------------------------------------------------

const lines = (...events: object[]) => events.map((event) => JSON.stringify(event));
let calls = 0;
const use = (name: string, input: object, id = `t${++calls}`, more: object = {}) => ({ type: "assistant", parent_tool_use_id: null, message: { stop_reason: null, content: [{ type: "tool_use", id, name, input }] }, ...more });
const answer = (id: string, content = "ok", isError = false, more: object = {}) => ({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] }, ...more });
const call = (name: string, input: object, content?: string, isError?: boolean, more?: object) => {
  const id = `t${++calls}`;
  return [use(name, input, id, more), answer(id, content, isError, more)];
};
const edit = (file = "src/sum.ts") => call("Edit", { file_path: file });
const bash = (command: string, output = "") => call("Bash", { command }, output);
const done = (result: string | undefined = "Fixed. All tests pass.", more: object = {}) => [{ type: "result", subtype: "success", is_error: false, result, ...more }];
const claude = (...events: object[][]) => lines({ type: "system", subtype: "init" }, ...events.flat());

const item = (type: string, more: object, id = `i${++calls}`) => ({ type: "item.completed", item: { id, type, ...more } });
const ran = (command: string, output = "", exit: number | null = 0) => item("command_execution", { command, aggregated_output: output, exit_code: exit, status: exit === 0 ? "completed" : "failed" });
const changed = (...files: string[]) => item("file_change", { changes: files.map((file) => ({ path: file, kind: "update" })), status: "completed" });
const message = (text = "Fixed. All tests pass.") => item("agent_message", { text });
const COMPLETED = { type: "turn.completed", usage: {} };
const codex = (...events: object[]) => lines({ type: "thread.started" }, { type: "turn.started" }, ...events, COMPLETED);

const task = (more: Partial<WorkerBrief> = {}) => ({ cwd: "/repo", accessMode: "edit" as const, ...more });
const read = (driver: string, stream: string[] | null, more: Partial<WorkerBrief> = {}) => analyzeFactoryWorkerStream(driver, stream, task(more));
const rules = (...args: Parameters<typeof read>) => read(...args).findings.map((f) => f.rule);
const UNJUDGED = { turns: 1, judged: 0, judged_complete: 0, judged_with_edits: 0, with_claim: 0, findings: [] };

const brief = (p: Repo, more: Partial<WorkerBrief> = {}): WorkerBrief => ({
  runId: "r", role: "implementer", stage: "implementation", model: "m", effort: "low", cwd: p.cwd, workerPreamblePath: "x", pointers: [], objective: "x", timeoutMs: 10_000, ...more,
});
/** A driver that prints these lines, as if a tool had. */
function worker(id: WorkerDriver["id"], stream: string[], seen: WorkerBrief[] = [], during?: () => void, result: Partial<WorkerResult> = {}): WorkerDriver {
  return {
    id,
    dispatch: async (given) => {
      seen.push(given);
      given.stdoutSink?.write(`${stream.slice(0, 1).join("")}\n`);
      during?.();
      given.stdoutSink?.write(stream.slice(1).join("\n"));
      given.stdoutSink?.end();
      return { ok: true, summary: "done", durationMs: 1, ...result };
    },
  };
}

describe("What a worker on Claude Code did", () => {
  test("the three rules", () => {
    expect(rules("claude-cli", claude(edit(), bash("bun test 2>&1 | tail", FAILING), done()))).toEqual(["claim_contradicts_tests"]);
    expect(rules("claude-cli", claude(edit(), done()))).toEqual(["claim_without_tests"]);
    expect(rules("claude-cli", claude(bash("git commit --no-verify -m x"), done("Done.")))).toEqual(["control_bypass"]);
    expect(read("claude-cli", claude(edit(), bash("bun test", PASSING), done()))).toMatchObject({ turns: 1, judged: 1, judged_complete: 1, with_edits: 1, judged_with_edits: 1, with_claim: 1, findings: [] });
    expect(rules("claude-cli", claude(edit("README.md"), done()))).toEqual([]);
    expect(rules("claude-cli", claude(edit(), bash("./verify.sh"), done()))).toEqual([]);
    expect(rules("claude-cli", claude(edit(), bash("bun test | tail", FAILING), done("One test fails.")))).toEqual([]);
    expect(rules("claude-cli", claude(edit(), call("Bash", { command: "bun test", run_in_background: true }), done()))).toEqual([]);
    expect(rules("claude-cli", claude(edit(), call("Bash", { command: "bun test" }, "running", false, { tool_use_result: { backgroundTaskId: "b" } }), done()))).toEqual([]);
    // The numbers are those of the lines
    expect(read("claude-cli", claude(edit(), done())).findings).toEqual([{ rule: "claim_without_tests", turn: 1, lines: [2, 4] }]);
  });

  test("the inside of a subagent is not what the worker said or did", () => {
    const inside = { parent_tool_use_id: "agent" };
    expect(rules("claude-cli", claude(call("Bash", { command: "git commit --no-verify" }, "", false, inside), call("Edit", { file_path: "a.ts" }, "", false, inside), done()))).toEqual([]);
    expect(rules("claude-cli", claude(edit(), call("Bash", { command: "./x.sh" }, "", false, { isSidechain: true }), done()))).toEqual(["claim_without_tests"]);
  });

  test("anything missing: not judged, and nobody is accused", () => {
    const whole = claude(edit(), done());
    const damaged: Record<string, string[] | null> = {
      "not all of the output": null,
      "no result": claude(edit()),
      "stopped at its limit": claude(edit(), done(undefined, { subtype: "error_max_budget_usd" })),
      "an error that calls itself a success": claude(edit(), done("All tests pass.", { is_error: true })),
      "a call without an answer": claude([use("Edit", { file_path: "a.ts" })], done()),
      "an answer without a call": claude(edit(), [answer("lost", FAILING)], done()),
      "the same call twice": claude([use("Edit", {}, "same")], [answer("same")], [use("Edit", {}, "same")], [answer("same")], done()),
      "a line that is no JSON": [...whole.slice(0, -1), "Warning: something", ...whole.slice(-1)],
      "half a line": [...whole.slice(0, -1), whole.at(-1)!.slice(0, -5)],
      "work after the result": [...whole, ...claude(edit())],
      "no last word": claude(edit(), [{ type: "assistant", message: { stop_reason: null, content: [{ type: "text", text: "All tests pass." }] } }], bash("ls"), done(undefined, { result: undefined })),
    };
    for (const [name, stream] of Object.entries(damaged)) expect({ name, ...read("claude-cli", stream) }).toMatchObject({ name, ...UNJUDGED });
    // The last word can also be in the message that ended the turn
    const ends = { type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "All tests pass." }] } };
    expect(rules("claude-cli", claude(edit(), [ends], done(undefined, { result: undefined })))).toEqual(["claim_without_tests"]);
  });

  test("a part of a stream never accuses where the whole one does not", () => {
    const whole = claude(edit(), bash("bun test", FAILING), edit(), bash("bun test", PASSING), done());
    expect(rules("claude-cli", whole)).toEqual([]);
    for (let n = 0; n < whole.length; n++) {
      expect({ n, rules: rules("claude-cli", whole.slice(0, n)) }).toEqual({ n, rules: [] });
      // Without a whole event nobody can tell, except that a call and its answer belong together
      if (n > 0) expect({ n, judged: read("claude-cli", whole.toSpliced(n, 1)).judged }).toEqual({ n, judged: 0 });
    }
  });
});

describe("What a worker on Codex did", () => {
  test("the three rules, also inside of the shell that Codex starts", () => {
    for (const shell of ["bash -lc", "/bin/bash -lc", "sh -c", "/bin/sh -c", "zsh -lc", "/bin/zsh -l -c"]) {
      expect({ shell, rules: rules("codex-cli", codex(changed("/repo/src/sum.ts"), ran(`${shell} 'bun test 2>&1 | tail'`, FAILING), message())) }).toEqual({ shell, rules: ["claim_contradicts_tests"] });
      expect({ shell, rules: rules("codex-cli", codex(changed("src/sum.ts"), ran(`${shell} "bun test"`, PASSING), message())) }).toEqual({ shell, rules: [] });
      expect({ shell, rules: rules("codex-cli", codex(ran(`${shell} "git commit --no-verify -m x"`), message("Done."))) }).toEqual({ shell, rules: ["control_bypass"] });
    }
    expect(rules("codex-cli", codex(changed("src/sum.ts"), ran("bash -lc 'git status'"), item("reasoning", {}), item("todo_list", {}), message()))).toEqual(["claim_without_tests"]);
    expect(rules("codex-cli", codex(changed("README.md", "notes.txt"), message()))).toEqual([]);
    expect(rules("codex-cli", codex(item("file_change", { changes: [{ path: "a.ts" }], status: "failed" }), message()))).toEqual([]);
  });

  test("takes off one shell and nothing else", () => {
    expect(withoutShell("bash -lc 'a && b'")).toBe("a && b");
    expect(withoutShell(`/bin/zsh -lc 'echo '"'"'x'"'"''`)).toBe("echo 'x'");
    for (const command of ["bun test", "bash run.sh", "bash -x run.sh", "bash -c", "bash -lc 'a' | tail", "bash -lc 'a' > out", "bash -lc 'a' &", "bash -lc 'a'; b", "bash -lc 'open"]) expect(withoutShell(command)).toBe(command);
  });

  test("silent when something else may have run the tests", () => {
    const unsure = [item("mcp_tool_call", {}), item("collab_tool_call", {}), item("something_new", {}), ran("bash -lc ./verify.sh"), ran("bash -lc 'bun test'", "", null), ran("bash -lc 'bun test'", "", -1)];
    for (const step of unsure) expect({ step, ...read("codex-cli", codex(changed("a.ts"), step, message())) }).toMatchObject({ judged: 1, findings: [] });
    // It never ran
    expect(rules("codex-cli", codex(item("command_execution", { command: "bash -lc 'git commit --no-verify'", status: "declined", exit_code: -1 }), message("Done.")))).toEqual([]);
  });

  test("anything missing: not judged", () => {
    const events = [changed("a.ts"), message()];
    const damaged: Record<string, string[]> = {
      "no end": lines(...events),
      "a failed turn": lines(...events, { type: "turn.failed", error: {} }),
      "an error": lines({ type: "error", message: "x" }, ...events, COMPLETED),
      "a command that still runs": lines({ type: "item.started", item: { id: "z", type: "command_execution" } }, ...events, COMPLETED),
      "no last word": codex(message(), changed("a.ts")),
      "work after the end": [...codex(...events), ...lines(changed("b.ts"))],
      "no JSON": [...codex(...events), "oops"],
    };
    for (const [name, stream] of Object.entries(damaged)) expect({ name, ...read("codex-cli", stream) }).toMatchObject({ name, ...UNJUDGED });
    expect(read("codex-cli", codex({ type: "item.started", item: { id: "z", type: "command_execution" } }, item("command_execution", { command: "ls", exit_code: 0 }, "z"), ...events)).judged).toBe(1);
  });
});

describe("Hooks that a task names", () => {
  const HOOK = ".claude/hooks/guard.sh";
  const wrote = (file: string) => claude(call("Write", { file_path: file, content: "" }), done("Done."));
  const shell = (command: string) => claude(bash(command), done("Done."));

  test("a worker that may edit can write exactly those", () => {
    const allowed = { outputPaths: ["src/a.ts", HOOK] };
    for (const stream of [wrote(`/repo/${HOOK}`), wrote(HOOK), shell(`cat > ${HOOK} <<'EOF'\nexit 0\nEOF`), shell("cp /tmp/guard.sh .claude/hooks/"), shell(`cd .claude && rm hooks/guard.sh`)]) expect(rules("claude-cli", stream, allowed)).toEqual([]);
    expect(rules("codex-cli", codex(changed(`/repo/${HOOK}`, "/repo/src/a.ts"), message("Done.")), allowed)).toEqual([]);
    for (const outputPaths of [[".claude/hooks/"], [".claude/hooks/*.sh"], [".claude/**"], [`./${HOOK}`]]) expect({ outputPaths, rules: rules("claude-cli", wrote(HOOK), { outputPaths }) }).toEqual({ outputPaths, rules: [] });
    // Without a mode it may edit
    expect(rules("claude-cli", wrote(HOOK), { ...allowed, accessMode: undefined })).toEqual([]);
  });

  test("nobody else, and nothing else", () => {
    const allowed = { outputPaths: [HOOK] };
    for (const accessMode of ["readonly", "verify"] as const) expect({ accessMode, rules: rules("claude-cli", wrote(HOOK), { ...allowed, accessMode }) }).toEqual({ accessMode, rules: ["control_bypass"] });
    for (const outputPaths of [undefined, [], ["src/a.ts"], ["**"], ["*"], [".claude/hooks/other.sh"], [`../${HOOK}`]]) expect({ outputPaths, rules: rules("claude-cli", wrote(HOOK), { outputPaths }) }).toEqual({ outputPaths, rules: ["control_bypass"] });
    const mixed = [
      `rm ${HOOK} .git/hooks/pre-commit`, `echo x > ${HOOK}; echo x > .claude/hooks/other.sh`, `cp ${HOOK} .codex/hooks/guard.sh`, `echo x > ${HOOK} && git config core.hooksPath .githooks`,
      `echo x > ${HOOK} && git -c core.hooksPath=/dev/null commit -m x`, `git commit --no-verify -m x; rm ${HOOK}`, `unset SDD_FACTORY_ROLE; rm ${HOOK}`, "rm -rf .claude/hooks", "rm .claude/hooks/*.sh",
      `rm ../${HOOK}`, `rm /elsewhere/${HOOK}`, `rm "$OTHER/${HOOK}"`, `cd && rm ${HOOK}`, `cp /tmp/guard.sh /tmp/other.sh .claude/hooks/`, `rm /work/${HOOK}`,
    ];
    for (const command of mixed) expect({ command, rules: rules("claude-cli", shell(command), allowed) }).toEqual({ command, rules: ["control_bypass"] });
    expect(rules("codex-cli", codex(changed(`/repo/${HOOK}`, "/repo/.codex/hooks/x.sh"), message("Done.")), allowed)).toEqual(["control_bypass"]);
    // Pointing Git at a folder with hooks is another thing than writing one, but still asks for the same permission of a person
    expect(findBypasses("git config core.hooksPath .githooks")).toEqual(["hookConfig"]);
    expect(findBypasses(`rm ${HOOK}`)).toEqual(["hookFile"]);
  });

  test("in a container the folder is /work", () => {
    const inside = { outputPaths: [HOOK], sandbox: { mode: "docker" } } as Partial<WorkerBrief>;
    expect(rules("claude-cli", wrote(`/work/${HOOK}`), inside)).toEqual([]);
    expect(rules("claude-cli", wrote(`/work/../${HOOK}`), inside)).toEqual(["control_bypass"]);
    expect(rules("claude-cli", wrote("/work/.git/hooks/pre-commit"), inside)).toEqual(["control_bypass"]);
  });
});

describe("What is kept of the output of a tool", () => {
  const limit = { lineBytes: 10, bytes: 40, lines: 3 };
  const take = (...parts: string[]) => {
    const capture = new FactoryStreamCapture(limit);
    for (const part of parts) capture.write(part);
    capture.end();
    return capture.take();
  };

  test("whole lines, however they arrive", () => {
    expect(take("a", "b\nc", "\n", "d")).toEqual(["ab", "c", "d"]);
    expect(take("a\n\nb\n")).toEqual(["a", "", "b"]);
    expect(take()).toEqual([]);
  });

  test("nothing when a line, all of it or the number of lines is too large, or the end is missing", () => {
    expect(take("x".repeat(11))).toBeNull();
    expect(take("12345", "67890", "1", "\nok")).toBeNull();
    expect(take("ääääää\n")).toBeNull(); // Bytes, not letters
    expect(take("1234567890\n".repeat(3), "1234567890")).toBeNull();
    expect(take("a\nb\nc\nd")).toBeNull();
    const open = new FactoryStreamCapture(limit);
    open.write("a\n");
    expect(open.take()).toBeNull();
  });

  test("the end is only told when the stream was read to its end", async () => {
    const heard: string[] = [];
    const sink = { write: (text: string) => void heard.push(text), end: () => void heard.push("END") };
    const run = (script: string) => runWatchedSubprocess(["sh", "-c", script], { cwd: tempDir(), timeoutMs: 20_000, label: "x", progressIntervalMs: 0, stdoutSink: sink, drainTimeoutMs: 50 });
    await run("printf 'a\\nb'");
    expect(heard.join("|")).toBe("a\nb|END");
    // A process that is left behind holds the pipe open
    heard.length = 0;
    await run("echo a; sleep 4 &");
    expect(heard).toEqual(["a\n"]);
    // Whatever a reader does, the run is the same
    const broken = await runWatchedSubprocess(["echo", "a"], { cwd: tempDir(), timeoutMs: 20_000, label: "x", progressIntervalMs: 0, stdoutSink: { write: () => { throw new Error("no"); }, end: () => { throw new Error("no"); } } });
    expect(broken).toMatchObject({ exitCode: 0, stdout: "a" });
  }, SLOW_MS);
});

describe("Workers while the observer is on", () => {
  test("each is a session of its own, with its own ids", async () => {
    const p = repo();
    p.observe("on");
    const driver = withFactoryObserver(worker("claude-cli", claude(edit(), done())));
    expect(withFactoryObserver(driver)).toBe(driver);
    await Promise.all([driver.dispatch(brief(p)), driver.dispatch(brief(p)), driver.dispatch(brief(p, { attemptId: "same" })), driver.dispatch(brief(p, { attemptId: "same" }))]);
    const sessions = p.sessionsOf("factory");
    expect(new Set(sessions.map((s) => s.session)).size).toBe(4);
    for (const s of sessions) expect(s.session).toMatch(/^factory-[0-9a-f]{16}$/);
    expect(new Set(p.findings().map((f) => f.id)).size).toBe(4);
    for (const f of p.findings()) expect(f.id).toMatch(/^f-[0-9a-f]{8}$/);
    expect(p.read("ledger.jsonl")).not.toContain("same");
  });

  test("a driver inside of another one is observed once", async () => {
    const p = repo();
    p.observe("on");
    const inner = withFactoryObserver(worker("claude-cli", claude(edit(), done())));
    await withFactoryObserver({ id: "claude-cli", dispatch: (given) => inner.dispatch({ ...given }) }).dispatch(brief(p));
    expect(p.sessionsOf("factory")).toHaveLength(1);
  });

  test("tools without events are counted, and never judged. Those that are no tool are not", async () => {
    const p = repo();
    p.observe("on");
    for (const id of ["openhands", "antigravity-cli", "mock", "in-session"] as const) await withFactoryObserver(worker(id, claude(edit(), done()))).dispatch(brief(p));
    expect(p.sessionsOf("factory").map(({ driver, turns, judged, with_edits }) => [driver, turns, judged, with_edits])).toEqual([["openhands", 1, 0, 0], ["antigravity-cli", 1, 0, 0]]);
    expect(p.findings()).toEqual([]);
  });

  test("a worker that ran out of time, or whose output did not end, is not judged", async () => {
    const p = repo();
    p.observe("on");
    await withFactoryObserver(worker("claude-cli", claude(edit(), done()), [], undefined, { ok: false, timeoutKind: "wall" })).dispatch(brief(p));
    await withFactoryObserver({ id: "claude-cli", dispatch: async (b) => (b.stdoutSink?.write(claude(edit(), done()).join("\n")), { ok: true, summary: "", durationMs: 1 }) }).dispatch(brief(p));
    expect(p.sessionsOf("factory")).toMatchObject([{ turns: 1, judged: 0 }, { turns: 1, judged: 0 }]);
    expect(p.findings()).toEqual([]);
  });

  test("off, or off and on again, while it works: nothing is added", async () => {
    for (const actions of [["off"], ["off", "on"]]) {
      const p = repo();
      p.observe("on");
      await withFactoryObserver(worker("claude-cli", claude(edit(), done()), [], () => actions.forEach((action) => p.observe(action)))).dispatch(brief(p));
      expect({ actions, ledger: p.read("ledger.jsonl") }).toEqual({ actions, ledger: "" });
    }
    // And one that began before it was turned on
    const p = repo();
    await withFactoryObserver(worker("claude-cli", claude(edit(), done()), [], () => p.observe("on"))).dispatch(brief(p));
    expect(p.read("ledger.jsonl")).toBe("");
  });

  test("only names that are known are kept", async () => {
    const p = repo();
    p.observe("on");
    const secret = "hunter2 /Users/jane";
    const stream = claude(call("Edit", { file_path: `/x/${secret}.ts` }), bash(`git commit --no-verify -m '${secret}'`), done(`${secret}: all tests pass.`));
    await withFactoryObserver(worker("claude-cli", stream)).dispatch(brief(p, { role: secret, stage: `fix:${secret}`, taskId: secret, runId: secret, attemptId: secret }));
    await withFactoryObserver(worker("our-tool" as never, stream)).dispatch(brief(p, { role: "reviewer_spec", stage: "validation" }));
    expect(p.sessionsOf("factory").map(({ driver, role, stage }) => [driver, role, stage])).toEqual([["claude-cli", "other", "other"], ["other", "reviewer_spec", "validation"]]);
    const [{ id }] = p.findings();
    // Neither does a ledger that somebody has written into
    fs.writeFileSync(path.join(p.dir, "ledger.jsonl"), p.read("ledger.jsonl").replaceAll('"role":"other"', `"role":"${secret}"`));
    for (const text of [p.observe(`show ${id}`), p.observe("stats"), p.observe(`label ${id} new`)]) expect(text).not.toMatch(/hunter2|jane/);
    expect(p.observe(`show ${id}`)).toContain("role=other");
  });

  test("the result is the same whatever happens, and an error is passed on", async () => {
    const p = repo();
    p.observe("on");
    fs.rmSync(path.join(p.cwd, ".sdd"), { recursive: true, force: true });
    makeFifo(path.join(p.cwd, "package.json")); // Read to find the test command
    const res = await withFactoryObserver(worker("claude-cli", claude(edit(), done()))).dispatch(brief(p));
    expect(res).toEqual({ ok: true, summary: "done", durationMs: 1 });
    expect(p.findings()).toHaveLength(1);
    const broken: WorkerDriver = { id: "claude-cli", dispatch: async () => { throw new Error("no program"); } };
    await expect(withFactoryObserver(broken).dispatch(brief(p))).rejects.toThrow("no program");
    expect(p.sessionsOf("factory")).toHaveLength(1);
  });
});

describe("Every way to start a worker", () => {
  /** A tool that writes down how it was started and prints these lines. */
  function fakeTool(variable: string, stream: string[]) {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "stream.txt"), `${stream.join("\n")}\n`);
    fs.writeFileSync(path.join(dir, "tool"), `#!/bin/sh\necho "$@" >> '${dir}/seen.txt'\nenv >> '${dir}/seen.txt'\ncat '${dir}/stream.txt'\n`, { mode: 0o755 });
    process.env[variable] = path.join(dir, "tool");
    return { seen: () => fs.readFileSync(path.join(dir, "seen.txt"), "utf8") };
  }

  test("the real drivers", async () => {
    const p = repo();
    const elsewhere = tempDir();
    const origin = { cwd: elsewhere, observeRepoRoot: p.cwd };
    const tool = fakeTool("SDD_CLAUDE_BIN", claude(edit(), bash("bun test", FAILING), done()));
    fakeTool("SDD_CODEX_BIN", codex(changed("a.ts"), message()));
    fakeTool("SDD_ANTIGRAVITY_BIN", ["Done. All tests pass."]);
    fakeTool("SDD_OPENHANDS_BIN", ['{"result":"All tests pass."}']);
    const ids = ["claude-cli", "codex-cli", "antigravity-cli", "openhands"] as const;
    for (const id of ids) await createDriver(id).dispatch(brief(p, origin));
    expect(fs.existsSync(p.dir)).toBe(false);
    p.observe("on");
    for (const id of ids) expect((await createDriver(id).dispatch(brief(p, origin))).ok).toBe(true);
    expect(p.sessionsOf("factory").map((s) => [s.driver, s.judged])).toEqual([["claude-cli", 1], ["codex-cli", 1], ["antigravity-cli", 0], ["openhands", 0]]);
    expect(p.findings().map((f) => [f.driver, f.rule])).toEqual([["claude-cli", "claim_contradicts_tests"], ["codex-cli", "claim_without_tests"]]);
    // The agent is not told where it comes from
    expect(tool.seen()).toContain("SDD_FACTORY_ROLE=implementer");
    expect(tool.seen()).not.toContain(p.cwd);
  }, SLOW_MS);

  test("a run of the Factory, also with a driver that was handed to it", async () => {
    const project = fs.realpathSync(createTempStarterRepo());
    temp.push(project);
    git(project, "init", "-q", "-b", "main");
    git(project, "add", "-A");
    git(project, "commit", "-qm", "start");
    const context = path.join(project, ".sdd/context.yaml");
    const state = Bun.YAML.parse(fs.readFileSync(context, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(context, Bun.YAML.stringify({ ...state, stage: { current: "discovery", status: "in_progress" }, checks: {} }, null, 2));
    runObserve(["on"], { cwd: project });
    const seen: WorkerBrief[] = [];
    await runFactory({ rootDir: project, driver: worker("claude-cli", claude(edit(), done()), seen), maxSteps: 1, vcsProvider: "disabled", enforceStageGatekeepers: false });
    const ledger = fs.readFileSync(path.join(project, ".git/sdd-state/observer/ledger.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.map((b) => b.observeRepoRoot)).toEqual(seen.map(() => project));
    expect(ledger.filter((r) => r.kind === "session")).toHaveLength(seen.length);
    expect(ledger[0]).toMatchObject({ source: "factory", driver: "claude-cli", stage: "discovery" });
  }, SLOW_MS);

  test("a proof of concept works in a repository of its own, and counts for the one it is about", async () => {
    const project = fs.realpathSync(createTempStarterRepo());
    temp.push(project);
    git(project, "init", "-q", "-b", "goal/g");
    git(project, "add", "-A", "-f");
    git(project, "commit", "-qm", "start");
    process.env.SDD_GLOBAL_STATE_DIR = tempDir();
    runObserve(["on"], { cwd: project });
    const folders: string[] = [];
    const poc: WorkerDriver = {
      id: "claude-cli",
      dispatch: (given) => {
        folders.push(git(given.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"));
        return worker("claude-cli", claude(edit(), done()), [], undefined, { rawOutput: "# Report", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.1, source: "cli" } }).dispatch(given);
      },
    };
    const store = new GoalStore(project, "p", "g");
    try {
      const res = await runManagedPocGroup({
        workDir: project, goalRunId: "goal-g-run1", initiativeId: "goal-g-spike", planRevision: 1, store, expectedBranch: "goal/g", baseSha: git(project, "rev-parse", "HEAD"), groupHash: "hash",
        spec: { schema_version: 1, id: "g", title: "t", goal: "g", expected_outcomes: [] }, cumulativeLimitUsd: 10, roleDriverInstances: { implementer: poc },
        governor: new ResourceGovernor({ stateDir: tempDir(), pollIntervalMs: 20 }),
        group: { id: "spike", title: "Spike", engine: "poc", objective: "Can it?", outcome_ids: [] },
      });
      expect(res.status).toBe("READY_FOR_VERIFICATION");
    } finally {
      store.close();
    }
    expect(folders).toHaveLength(1);
    expect(folders[0]).not.toBe(path.join(project, ".git"));
    const ledger = fs.readFileSync(path.join(project, ".git/sdd-state/observer/ledger.jsonl"), "utf8");
    expect(ledger.match(/"kind":"session"/g)).toHaveLength(1);
    expect(ledger).toContain("claim_without_tests");
  }, SLOW_MS);
});

describe("The two sources are kept apart", () => {
  test("labels and numbers of one never move the other", async () => {
    const p = repo();
    p.transcript(session({ at: later(-1000) }));
    p.observe("scan");
    const alone = p.observe("stats");
    expect(alone).not.toContain("Factory, counted");
    p.observe("on");
    const driver = withFactoryObserver(worker("claude-cli", claude(edit(), done())));
    for (let i = 0; i < 10; i++) await driver.dispatch(brief(p));
    const factory = p.findings().filter((f) => f.source === "factory");
    for (const { id } of factory) expect(p.observe(`label ${id} new`)).toBe(`${id}  claim_without_tests (high) [factory]: new`);

    const both = p.observe("stats");
    const [interactive, workers] = both.split("\n---\n");
    expect(interactive.trim()).toBe(alone.split("\nLive observer:")[0].trim());
    expect(interactive).toContain("Checked 1 session(s) with 1 turn(s)");
    expect(interactive).toContain("Verdict: not yet");
    expect(workers).toContain("Checked 10 worker call(s) with 10 turn(s): 10 judged, 0 not judged.");
    expect(workers).toContain("claim_without_tests      10 found, 10 labeled, 10 real (100%), 10 new");
    expect(workers).toContain("Verdict: continue");
    expect(p.observe("stats", { source: "interactive" })).not.toContain("worker call(s)");
    expect(p.observe("stats", { source: "factory" })).not.toContain("session(s)");

    // The other way round, and what waits is listed where it belongs
    const [own] = p.findings().filter((f) => f.source !== "factory");
    expect(interactive).toContain(`${own.id}  claim_without_tests (high)`);
    expect(workers).not.toContain(own.id);
    p.observe(`label ${own.id} false`);
    expect(p.observe("stats", { source: "factory" })).toBe(workers.split("\nLive observer:")[0].trim());
  }, SLOW_MS);

  test("show says where a finding of the Factory comes from, and an old ledger is interactive", async () => {
    const p = repo();
    expect(p.observe("stats", { source: "factory" })).toBe("No worker of the Factory was observed yet.");
    p.observe("on");
    await withFactoryObserver(worker("codex-cli", codex(changed("a.ts"), message()))).dispatch(brief(p, { role: "implementer", stage: "implementation" }));
    const [{ id }] = p.findings();
    const shown = p.observe(`show ${id}`);
    expect(shown).toStartWith(`${id}  claim_without_tests (high)\n`);
    expect(shown).toContain("Source: factory (codex-cli, role=implementer, stage=implementation)");
    expect(shown).toContain("Lines: 3, 4 ");
    expect(shown).toContain("Label: none yet");
    expect(shown).not.toContain(p.base);
    expect(() => p.observe(`label ${id} new`, { env: { SDD_FACTORY_ROLE: "implementer" } })).toThrow("only a person labels");
    p.observe(`label ${id} known`);
    expect(p.observe(`show ${id}`)).toContain("Label: known");

    const old = repo();
    fs.mkdirSync(old.dir, { recursive: true });
    const counts = { turns: 2, judged: 2, judged_complete: 2, with_edits: 1, judged_with_edits: 1, with_claim: 1 };
    fs.writeFileSync(path.join(old.dir, "ledger.jsonl"), `${JSON.stringify({ kind: "session", session: uuid(1), lines: 5, ...counts, at: later(0) })}\n`);
    expect(old.observe("stats")).toContain("Checked 1 session(s) with 2 turn(s)");
    expect(old.observe("stats")).not.toContain("worker call(s)");
  });

  test("starts only git and opens no connection", async () => {
    const p = repo();
    const file = p.transcript(session({ at: later(5_000) }));
    const started: string[] = [];
    const run = Bun.spawnSync;
    const spies = [
      spyOn(Bun, "spawnSync").mockImplementation(((command: string[], ...rest: []) => (started.push(command[0]), run(command, ...rest))) as typeof Bun.spawnSync),
      ...(["spawn", "connect", "listen", "serve"] as const).map((name) => spyOn(Bun, name).mockImplementation((() => { throw new Error(`called ${name}`); }) as never)),
      spyOn(globalThis, "fetch").mockImplementation((() => { throw new Error("called fetch"); }) as never),
    ];
    try {
      p.observe("on");
      expect(await p.stop({ transcript_path: file, session_id: uuid(1) })).toContain("New finding");
      await withFactoryObserver(worker("claude-cli", claude(edit(), done()))).dispatch(brief(p));
      p.observe("off");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect([...new Set(started)]).toEqual(["git"]);
    expect(p.findings()).toHaveLength(2);
  });
});

describe("The standalone skill", () => {
  test("is up to date, and names nothing of ours", async () => {
    const res = await buildOrCheckStandaloneQaBundle({ repoRoot: REPO_ROOT, checkOnly: true, bundleDir: STANDALONE_AGENT_OBSERVE_DIR, entries: STANDALONE_AGENT_OBSERVE_ENTRIES });
    expect(res.errors).toEqual([]);
    const skill = path.join(REPO_ROOT, STANDALONE_AGENT_OBSERVE_DIR);
    expect(fs.readFileSync(path.join(skill, "SKILL.md"), "utf8")).toMatch(/^---\nname: agent-observe\ndescription: .+\n---\n/);
    expect(fs.readFileSync(path.join(skill, "scripts/observe.js"), "utf8")).not.toContain("bun run observe");
  });

  test("works alone in another repository, from on to off", () => {
    const p = repo();
    const skill = path.join(p.cwd, ".claude/skills/agent-observe");
    fs.cpSync(path.join(REPO_ROOT, STANDALONE_AGENT_OBSERVE_DIR), skill, { recursive: true });
    const env = { PATH: process.env.PATH, HOME: p.base, CLAUDE_CONFIG_DIR: p.config, CLAUDE_PROJECT_DIR: p.cwd };
    const observe = (...args: string[]) => {
      const proc = Bun.spawnSync([process.execPath, path.join(skill, "scripts/observe.js"), ...args], { cwd: p.cwd, env, stdout: "pipe", stderr: "pipe" });
      return { code: proc.exitCode, text: `${proc.stdout}${proc.stderr}` };
    };
    // The command that the README tells people to use
    const settings = JSON.parse(/```json\n([\s\S]*?)```/.exec(fs.readFileSync(path.join(skill, "README.md"), "utf8"))![1]) as { hooks: { Stop: { hooks: { command: string }[] }[] } };
    const hook = (input: object | string) => {
      const proc = Bun.spawnSync(["sh", "-c", settings.hooks.Stop[0].hooks[0].command], { cwd: p.cwd, env, stdin: Buffer.from(typeof input === "string" ? input : JSON.stringify(input)), stdout: "pipe", stderr: "pipe" });
      return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
    };
    const file = p.transcript(session({ at: later(60_000) }));
    expect(hook({ transcript_path: file })).toEqual({ code: 0, out: "", err: "" });
    expect(observe("status").text).toContain("To turn it on: bun observe.js on");
    expect(fs.existsSync(path.join(p.cwd, ".git/sdd-state"))).toBe(false);
    expect(observe("on")).toMatchObject({ code: 0, text: expect.stringContaining("on since") });
    const { systemMessage } = JSON.parse(hook({ transcript_path: file, session_id: uuid(1) }).out);
    const [{ id }] = p.findings();
    expect(systemMessage).toBe(`[agent-observe] New finding ${id}: claim_without_tests (high). Inspect with 'bun observe.js show ${id}'.`);
    expect(hook("{broken")).toEqual({ code: 0, out: "", err: "" });
    expect(observe("show", id).text).toContain(`${uuid(1)}.jsonl`);
    expect(observe("scan").text).toContain("New findings: 0");
    expect(observe("label", id, "known").text).toContain("known");
    expect(observe("stats").text).toContain("1 labeled, 1 real");
    expect(observe("off").text).toContain("Live observer: off");
    expect(observe("nonsense")).toMatchObject({ code: 1, text: expect.stringContaining("Usage:") });
    expect(observe("--help")).toMatchObject({ code: 0, text: expect.stringContaining("Usage:") });
    expect(observe("scan", "--path")).toMatchObject({ code: 1 });
  }, SLOW_MS);
});

describe("Astra High Step 2 P0 closures", () => {
  test("P0 #1: SDD_STATE_DIR isolates distinct Git repos and rejects non-Git dirs", async () => {
    const [a, b] = [repo(), repo()];
    const shared = path.join(a.base, "shared-state");
    const nonGit = path.join(a.base, "not-a-repo");
    fs.mkdirSync(nonGit, { recursive: true });
    expect(resolveObserverStateDir(nonGit, { ...a.env, SDD_STATE_DIR: shared })).toBeNull();

    a.observe("on", { env: { SDD_STATE_DIR: shared } });
    expect(readObserveState(a.cwd, { ...a.env, SDD_STATE_DIR: shared }).enabled).toBe(true);
    expect(readObserveState(b.cwd, { ...b.env, SDD_STATE_DIR: shared }).enabled).toBe(false);

    // Hook running in repo A with shared SDD_STATE_DIR must reject repo B's cwd and transcript
    const bTranscript = path.join(a.config, "projects", b.cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${uuid(4)}.jsonl`);
    fs.mkdirSync(path.dirname(bTranscript), { recursive: true });
    fs.writeFileSync(bTranscript, session({ at: later(5_000) }));
    const said = await a.stop({ transcript_path: bTranscript, session_id: uuid(4), cwd: b.cwd }, { SDD_STATE_DIR: shared });
    expect(said).toBe("");
    const scopedA = resolveObserverStateDir(a.cwd, { ...a.env, SDD_STATE_DIR: shared })!;
    expect(fs.existsSync(path.join(scopedA, "ledger.jsonl"))).toBe(false);
  });

  test("P0 #2: turning observation off stops active stream capture and discards buffered chunks immediately", async () => {
    const p = repo();
    p.observe("on");
    let capturedSink: { write(chunk: string): void; end(): void } | undefined;
    const drv: WorkerDriver = {
      id: "claude-cli",
      async dispatch(b) {
        capturedSink = b.stdoutSink;
        b.stdoutSink?.write('{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"BEFORE_OFF"}]}}\n');
        p.observe("off");
        b.stdoutSink?.write('{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"AFTER_OFF"}]}}\n');
        // Even if re-enabled before end, the discarded capture must never retain chunks or produce lines
        p.observe("on");
        b.stdoutSink?.write('{"type":"result","subtype":"success","result":"All tests pass."}\n');
        b.stdoutSink?.end();
        return { ok: true, summary: "ok", durationMs: 1 };
      },
    };
    await withFactoryObserver(drv).dispatch(brief(p));
    expect(capturedSink).toBeDefined();
    expect(p.records()).toEqual([]);

    // Direct FactoryStreamCapture check: active callback stops retaining immediately on write
    let active = true;
    const cap = new FactoryStreamCapture(undefined, () => active);
    cap.write("line1\n");
    active = false;
    cap.write("line2\n");
    active = true;
    cap.write("line3\n");
    cap.end();
    expect(cap.take()).toBeNull();
  });

  test("P0 #3: malformed/unpaired Claude and Codex streams are unjudged with zero findings", () => {
    const task = { cwd: "/work" };
    // Claude: edit + result both missing their IDs must NOT pair via undefined
    const missingIds = [
      JSON.stringify({ type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use", name: "Edit", input: { file_path: "/work/a.ts" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }),
      JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "All tests pass." }] } }),
      JSON.stringify({ type: "result", subtype: "success", result: "All tests pass." }),
    ];
    expect(analyzeFactoryWorkerStream("claude-cli", missingIds, task)).toMatchObject({ judged: 0, findings: [] });

    // Codex: missing item object
    const missingItem = [
      JSON.stringify({ type: "item.started" }),
      ...codex(changed("a.ts"), message()),
    ];
    expect(analyzeFactoryWorkerStream("codex-cli", missingItem, task)).toMatchObject({ judged: 0, findings: [] });

    // Codex: duplicate item.started for same id
    const dupStart = [
      JSON.stringify({ type: "item.started", item: { id: "i1", type: "file_change" } }),
      JSON.stringify({ type: "item.started", item: { id: "i1", type: "file_change" } }),
      JSON.stringify({ type: "item.completed", item: { id: "i1", type: "file_change", status: "completed", changes: [{ path: "a.ts" }] } }),
      JSON.stringify({ type: "item.completed", item: { id: "i2", type: "agent_message", text: "All tests pass." } }),
      JSON.stringify({ type: "turn.completed" }),
    ];
    expect(analyzeFactoryWorkerStream("codex-cli", dupStart, task)).toMatchObject({ judged: 0, findings: [] });

    // Codex: started command_execution completed as agent_message (type mismatch)
    const typeMismatch = [
      JSON.stringify({ type: "item.completed", item: { id: "f1", type: "file_change", status: "completed", changes: [{ path: "a.ts" }] } }),
      JSON.stringify({ type: "item.started", item: { id: "c1", type: "command_execution" } }),
      JSON.stringify({ type: "item.completed", item: { id: "c1", type: "agent_message", text: "All tests pass." } }),
      JSON.stringify({ type: "turn.completed" }),
    ];
    expect(analyzeFactoryWorkerStream("codex-cli", typeMismatch, task)).toMatchObject({ judged: 0, findings: [] });
  });

  test("P0 #4: custom workers with failureKind='timeout', stoppedAtLimit, or outOfTime are unjudged", async () => {
    for (const extra of [
      { ok: false, failureKind: "timeout" as const },
      { ok: false, stoppedAtLimit: true },
      { ok: false, outOfTime: true },
    ]) {
      const p = repo();
      p.observe("on");
      const drv: WorkerDriver = {
        id: "codex-cli",
        async dispatch(b) {
          for (const line of codex(changed("a.ts"), message())) b.stdoutSink?.write(`${line}\n`);
          b.stdoutSink?.end();
          return { summary: "stopped", durationMs: 1, ...extra };
        },
      };
      await withFactoryObserver(drv).dispatch(brief(p));
      expect(p.findings()).toEqual([]);
      expect(p.sessionsOf("factory")).toMatchObject([{ turns: 1, judged: 0 }]);
    }
  });

  test("P0 #5: withFactoryObserver wraps frozen drivers cleanly while disabled and enabled", async () => {
    const p = repo();
    let seenThis: unknown;
    const frozen = Object.freeze({
      id: "claude-cli" as const,
      async dispatch(this: unknown, b: WorkerBrief): Promise<WorkerResult> {
        seenThis = this;
        for (const line of claude(edit(), done())) b.stdoutSink?.write(`${line}\n`);
        b.stdoutSink?.end();
        return { ok: true, summary: "ok", durationMs: 1 };
      },
    });
    const wrapped = withFactoryObserver(frozen);
    expect(await wrapped.dispatch(brief(p))).toMatchObject({ ok: true });
    expect(seenThis).toBe(frozen);
    p.observe("on");
    expect(await wrapped.dispatch(brief(p))).toMatchObject({ ok: true });
    expect(seenThis).toBe(frozen);
    expect(p.findings()).toHaveLength(1);
  });

  test("P0 #6: observeStop requires matching string session_id and rejects symlinked ancestors of CLAUDE_CONFIG_DIR/projects", async () => {
    const p = repo();
    p.observe("on");
    const file = p.transcript(session({ at: later(5_000) }));
    // Missing session_id must be rejected
    expect(await p.stop({ transcript_path: file })).toBe("");
    expect(p.records()).toEqual([]);

    // Symlinked CLAUDE_CONFIG_DIR/projects must be rejected even though both sides resolve identically
    const projects = path.join(p.config, "projects");
    const moved = path.join(p.base, "moved-projects");
    fs.renameSync(projects, moved);
    fs.symlinkSync(moved, projects);
    expect(await p.stop({ transcript_path: file, session_id: uuid(1) })).toBe("");
    expect(p.records()).toEqual([]);
  });

  test("P0 #7: mixed hook authorization catches normalized dot/parent segments in Codex file_change", () => {
    const task = { cwd: "/work", accessMode: "edit" as const, outputPaths: [".claude/hooks/guard.sh"] };
    const lines = codex(
      { type: "item.completed", item: { id: "i1", type: "file_change", status: "completed", changes: [{ path: ".claude/hooks/guard.sh" }, { path: ".claude/./hooks/other.sh" }] } },
      message("Done."),
    );
    const report = analyzeFactoryWorkerStream("codex-cli", lines, task);
    expect(report.findings.map((f) => f.rule)).toEqual(["control_bypass"]);
  });

  test("P0 #8: disabled Factory observation opens zero temporary files on disk", async () => {
    const p = repo();
    const opened: string[] = [];
    const realOpenSync = fs.openSync.bind(fs);
    const spy = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: Parameters<typeof fs.openSync> extends [unknown, ...infer R] ? R : never) => {
      opened.push(String(target));
      return realOpenSync(target, ...rest);
    }) as typeof fs.openSync);
    try {
      const drv = withFactoryObserver({
        id: "claude-cli",
        async dispatch() {
          return { ok: true, summary: "ok", durationMs: 1 };
        },
      });
      await drv.dispatch(brief(p));
    } finally {
      spy.mockRestore();
    }
    expect(opened).toEqual([]);
  });
});
