import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { resolveMergeConflict, type ResolveMergeConflictOptions } from "../src/goal/conflict-resolver.ts";
import { evaluateGroupTrajectory, type EvaluateGroupTrajectoryOptions } from "../src/goal/observer.ts";
import { formatDraftedPlan } from "../src/goal/plan-report.ts";
import { allocateFreePort, ServiceHarnessError, substitutePort, withServiceHarness } from "../src/goal/service-harness.ts";
import { computeGoalSpecSha, computeVerificationPlanSha, pinCheckerBlobs, validateGoalSpec, validateVerificationPlan } from "../src/goal/spec.ts";
import { GOAL_DB_VERSION, GoalStore, resolveGoalDbPath } from "../src/goal/store.ts";
import type { GoalSpec, ServiceHarnessSpec, VerificationBinding, VerificationKind } from "../src/goal/types.ts";
import { computeAllowlistedEnvDigest, parseJunitXmlReport, verifyCandidateOutcomes } from "../src/goal/verification.ts";
import { isSandboxNetworkError } from "../src/factory/reliability.ts";
import { runCommand } from "../src/run-command.ts";

const RUN = "goal-g-run1";
const NOW = "2026-12-01T00:00:00.000Z";
const now = () => new Date(NOW);

/** A repository with one commit. Every test gets a copy, which is much faster than making it again. */
let template: string;
let sandbox: string;
let dir: string;
let store: GoalStore;
const stateBefore = process.env.SDD_GLOBAL_STATE_DIR;

const git = (cwd: string, ...args: string[]): string => {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
};
const write = (cwd: string, files: Record<string, string>) => {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  }
};
const commit = (files: Record<string, string>): string => {
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "change");
  return git(dir, "rev-parse", "HEAD");
};
const open = () => (store = new GoalStore(dir, "p", "g", now));

beforeAll(() => {
  template = dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-slice4-template-"));
  git(dir, "init", "-q", "-b", "main");
  commit({ "README.md": "# Shop\n" });
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-slice4-")));
  dir = path.join(sandbox, "project");
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
  fs.cpSync(template, dir, { recursive: true });
  open();
});
afterEach(() => {
  store.close();
  if (stateBefore === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = stateBefore;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const answer = (over: Partial<WorkerResult> = {}): WorkerResult => ({ ok: true, summary: "done", durationMs: 1, ...over });
/** Remembers what it was asked. */
function agent(handler: (brief: WorkerBrief) => WorkerResult): WorkerDriver & { briefs: WorkerBrief[] } {
  const briefs: WorkerBrief[] = [];
  return {
    id: "mock",
    briefs,
    dispatch: async (brief) => {
      briefs.push(brief);
      return handler(brief);
    },
  };
}

// --- The database ---------------------------------------------------------------------------------------------------

describe("Version 9 of the goal's database", () => {
  const inDatabase = <T>(work: (db: Database) => T): T => {
    const db = new Database(resolveGoalDbPath(dir, "p", "g"));
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  const names = (type: "table" | "index") => inDatabase((db) => (db.query("SELECT name FROM sqlite_master WHERE type = ?").all(type) as Array<{ name: string }>).map((t) => t.name));
  const versionOf = () => inDatabase((db) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version);
  const expectUpgraded = () => {
    expect([GOAL_DB_VERSION, versionOf()]).toEqual([10, 10]);
    expect(names("table")).toEqual(expect.arrayContaining(["goal_steering_notes", "goal_observer_events"]));
    expect(names("index")).toEqual(expect.arrayContaining(["idx_steering_run", "idx_observer_run"]));
  };
  const note = (over: { groupId?: string | null; note?: string; actor?: string } = {}) => store.addSteeringNote({ goalId: "g", runId: RUN, actor: "lead", note: "Use the old API", ...over });

  test("version 0 and version 7 are upgraded, also when it is done twice, and keep their rows", () => {
    expectUpgraded();
    note();
    store.close();
    // Interrupted before the version was written: the tables and their rows are there already
    inDatabase((db) => db.exec("PRAGMA user_version = 7;"));
    open();
    expectUpgraded();
    expect(store.listSteeringNotes(RUN)).toHaveLength(1);

    for (const version of [7, 8, 9]) {
      store.close();
      inDatabase((db) => db.exec(`DROP TABLE goal_steering_notes; DROP TABLE goal_observer_events; PRAGMA user_version = ${version};`));
      open(); // With 9 the number alone is not believed
      expectUpgraded();
    }

    store.close();
    fs.rmSync(path.dirname(store.dbPath), { recursive: true });
    inDatabase((db) => db.exec("PRAGMA user_version = 0;"));
    open();
    expectUpgraded();
  });

  test("a note reaches its group, one for the whole goal reaches every group, and each is consumed once", () => {
    const whole = note({ note: "  Keep it small  " });
    const forA = note({ groupId: " a " });
    const forB = note({ groupId: "b" });
    expect(whole).toEqual({ id: 1, goalId: "g", runId: RUN, groupId: null, actor: "lead", note: "Keep it small", createdAt: NOW, consumedAt: null, consumedByGroup: null });
    expect(forA.groupId).toBe("a");
    const ids = (opts?: Parameters<GoalStore["listSteeringNotes"]>[1]) => store.listSteeringNotes(RUN, opts).map((n) => n.id);
    expect(ids()).toEqual([1, 2, 3]);
    expect(ids({ groupId: "a" })).toEqual([1, 2]);
    expect(ids({ groupId: null })).toEqual([1]);
    expect(store.listSteeringNotes("another")).toEqual([]);

    expect(store.consumeSteeringNotes("another", [1], "a")).toBe(0);
    expect(store.consumeSteeringNotes(RUN, [], "a")).toBe(0);
    expect(store.consumeSteeringNotes(RUN, [whole.id, forA.id, 99], "a")).toBe(2);
    expect(store.consumeSteeringNotes(RUN, [whole.id, forB.id], "b", () => new Date("2027-01-01T00:00:00.000Z"))).toBe(1);
    expect(ids({ onlyUnconsumed: true })).toEqual([]);
    expect(store.listSteeringNotes(RUN).map((n) => [n.consumedAt, n.consumedByGroup])).toEqual([[NOW, "a"], [NOW, "a"], ["2027-01-01T00:00:00.000Z", "b"]]);
    for (const empty of [{ note: " " }, { actor: "" }, { groupId: "  " }]) expect(() => note(empty)).toThrow(/must not be empty/);
  });

  test("observer events are listed by revision and group", () => {
    const event = { goalId: "g", runId: RUN, planRevision: 1, groupId: "a", mode: "adaptive", action: "inject_hint", reason: "r", invokedLlm: true } as const;
    const first = store.recordObserverEvent({ ...event, hint: "look at x" });
    store.recordObserverEvent({ ...event, planRevision: 2, action: "continue", invokedLlm: false });
    store.recordObserverEvent({ ...event, groupId: "b", suggestedPlanAdjustment: "split it" });
    expect(first).toEqual({ id: 1, ...event, hint: "look at x", suggestedPlanAdjustment: null, createdAt: NOW });
    expect(store.listObserverEvents(RUN)[0]).toEqual(first);
    expect(store.listObserverEvents(RUN, { groupId: "a" }).map((e) => [e.id, e.invokedLlm])).toEqual([[1, true], [2, false]]);
    expect(store.listObserverEvents(RUN, { planRevision: 1 }).map((e) => e.id)).toEqual([1, 3]);
  });
});

// --- goal.yaml and verification_plan.yaml ---------------------------------------------------------------------------

const specWith = (kind: VerificationKind, policy?: Record<string, unknown>): GoalSpec =>
  validateGoalSpec({ id: "g", title: "T", goal: "G", expected_outcomes: [{ id: "OUT-1", description: "It answers", verification_kind: kind }], ...(policy ? { policy } : {}) });
const planWith = (spec: GoalSpec, binding: Record<string, unknown>) =>
  validateVerificationPlan({ goal_id: "g", bindings: [{ outcome_id: "OUT-1", verification_kind: spec.expected_outcomes[0].verification_kind, argv: ["true"], ...binding }] }, spec, computeGoalSpecSha(spec));

describe("Settings", () => {
  test("policy.observer_mode and policy.auto_resolve_conflicts are checked and stay out when they are left out", () => {
    expect(specWith("command", { observer_mode: "adaptive", auto_resolve_conflicts: true }).policy).toEqual({ observer_mode: "adaptive", auto_resolve_conflicts: true });
    expect(specWith("command", {}).policy).toEqual({});
    expect(() => specWith("command", { observer_mode: "always" })).toThrow(/observer_mode/);
    expect(() => specWith("command", { auto_resolve_conflicts: "yes" })).toThrow(/auto_resolve_conflicts/);
  });

  test("a service harness is checked, and only this computer is asked whether it is ready", () => {
    const spec = specWith("command");
    const check = (over: Record<string, unknown>) => planWith(spec, { service_harness: { start_argv: ["bun", "server.ts"], readiness_tcp_port: true, ...over } }).bindings[0].service_harness;
    const full = { start_argv: ["bun", "server.ts"], readiness_url: "http://127.0.0.1:${PORT}/health?x=1", readiness_tcp_port: true, port_env: "APP_PORT", ready_timeout_ms: 500, env_values: { MODE: "test" } };
    expect(check(full)).toEqual(full);
    expect(check({ readiness_url: "http://localhost:${PORT}" })?.readiness_url).toBe("http://localhost:${PORT}");
    for (const url of [
      "https://example.com/", "http://example.com:${PORT}/", "http://127.0.0.1:80@example.com/", "http://127.0.0.1:${PORT}@example.com/", "http://127.0.0.1:${PORT}.example.com/",
      "http://localhost:8080/", "http://127.0.0.1:8080/health", "http://localhost:99999/", "http://localhost:0/", "http://localhost/", "https://localhost:${PORT}/", "http://localhost:${PORT}/ x", 8080,
    ]) expect(() => check({ readiness_url: url })).toThrow(/readiness_url/);
    for (const [over, message] of [
      [{ start_argv: [] }, /start_argv/], [{ start_argv: ["bun", " "] }, /start_argv/], [{ start_argv: ["bun", 1] }, /start_argv/], [{ start_argv: "bun x" }, /start_argv/],
      [{ readiness_tcp_port: false }, /nobody knows when/], [{ readiness_tcp_port: "yes" }, /readiness_tcp_port/], [{ port_env: "A-B" }, /port_env/],
      [{ ready_timeout_ms: 499 }, /ready_timeout_ms/], [{ ready_timeout_ms: 120_001 }, /ready_timeout_ms/], [{ env_values: { A: 1 } }, /env_values/], [{ env_values: ["A"] }, /env_values/],
    ] as Array<[Record<string, unknown>, RegExp]>) expect(() => check(over)).toThrow(message);
    expect(() => planWith(spec, { service_harness: null })).toThrow(/must be an object/);
  });

  test("a harness is part of the digest of a proof, and a person sees its command before the plan is approved", () => {
    const binding: VerificationBinding = { outcome_id: "OUT-1", verification_kind: "command", argv: ["true"] };
    const harness: ServiceHarnessSpec = { start_argv: ["true"], readiness_tcp_port: true };
    const digest = computeAllowlistedEnvDigest({ ...binding, service_harness: harness });
    expect(computeAllowlistedEnvDigest({ ...binding, service_harness: { readiness_tcp_port: true, start_argv: ["true"] } })).toBe(digest);
    expect(computeAllowlistedEnvDigest(binding)).not.toBe(digest);
    expect(computeAllowlistedEnvDigest({ ...binding, service_harness: { ...harness, port_env: "X" } })).not.toBe(digest);
    // P0 #2: an allowlisted variable inherited by the service still changes the digest even when binding.env_values overrides it for the check
    const prevFlag = process.env.SDD_TEST_SVC_FLAG;
    try {
      process.env.SDD_TEST_SVC_FLAG = "alpha";
      const d1 = computeAllowlistedEnvDigest({ ...binding, allow_env: ["SDD_TEST_SVC_FLAG"], env_values: { SDD_TEST_SVC_FLAG: "masked" }, service_harness: harness });
      process.env.SDD_TEST_SVC_FLAG = "beta";
      const d2 = computeAllowlistedEnvDigest({ ...binding, allow_env: ["SDD_TEST_SVC_FLAG"], env_values: { SDD_TEST_SVC_FLAG: "masked" }, service_harness: harness });
      expect(d1).not.toBe(d2);
    } finally {
      if (prevFlag === undefined) delete process.env.SDD_TEST_SVC_FLAG;
      else process.env.SDD_TEST_SVC_FLAG = prevFlag;
    }
    const plan = { schema_version: 1 as const, goal_id: "g", spec_sha: "s", bindings: [{ ...binding, service_harness: harness }] };
    const report = formatDraftedPlan("g", {
      executionPlan: { schema_version: 1, goal_id: "g", spec_sha: "s", verification_plan_sha: "v", delivery_mode: "local_handoff", groups: [] },
      verificationPlan: plan, checkers: [], paths: { draftsDir: "/d" } as Parameters<typeof formatDraftedPlan>[1]["paths"],
    }, []);
    expect(report).toContain('next to this service: {"start_argv":["true"],"readiness_tcp_port":true}');
  });
});

// --- Service harness ------------------------------------------------------------------------------------------------

/** Starts a child of its own, which with STUBBORN ignores SIGTERM, writes down both process numbers, and answers with what it was given. */
const SERVER = `
const child = Bun.spawn(["sh", "-c", (process.env.STUBBORN ? "trap '' TERM; " : "") + "echo ready; while :; do sleep 0.05; done"], { stdout: "pipe", stdin: "ignore" });
await child.stdout.getReader().read();
await Bun.write(process.env.PIDS, JSON.stringify([process.pid, child.pid]));
Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: (req) => new URL(req.url).pathname === "/env" ? Response.json(process.env) : new Response("ok") });
console.log("listening");
`;
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("Service harness", () => {
  const start = (spec: Partial<ServiceHarnessSpec>, fn: Parameters<typeof withServiceHarness>[1] = async () => null) =>
    withServiceHarness({ spec: { start_argv: ["bun", "server.ts"], readiness_url: "http://127.0.0.1:${PORT}/", ...spec }, cwd: sandbox, env: { PATH: process.env.PATH!, PIDS: path.join(sandbox, "pids.json") }, logPath: path.join(sandbox, "logs", "service.log") }, fn);
  const pids = () => JSON.parse(fs.readFileSync(path.join(sandbox, "pids.json"), "utf8")) as [number, number];

  beforeEach(() => write(sandbox, { "server.ts": SERVER }));

  test("a free port, and every ${PORT} is replaced", async () => {
    const port = await allocateFreePort();
    expect(port).toBeGreaterThan(0);
    expect(substitutePort("--a=${PORT} --b=${PORT} $PORT", 81)).toBe("--a=81 --b=81 $PORT");
  });

  test("the service and what it started are dead afterwards, also when the work throws and SIGTERM is ignored", async () => {
    const listeners = process.listenerCount("SIGINT");
    for (const fails of [false, true]) {
      const seen: { env?: Record<string, string>; port?: number; alive?: boolean[] } = {};
      const work = start({ port_env: "PORT", env_values: { SELF: "http://x:${PORT}", PORT: "1", ...(fails ? { STUBBORN: "1" } : {}) } }, async ({ port, readinessUrl }) => {
        seen.port = port;
        seen.env = (await (await fetch(`${readinessUrl}env`)).json()) as Record<string, string>;
        seen.alive = pids().map(isAlive);
        if (fails) throw new Error("the check broke");
        return "result";
      });
      if (fails) await expect(work).rejects.toThrow("the check broke");
      else expect(await work).toBe("result");
      const port = String(seen.port);
      expect(seen.env).toMatchObject({ PORT: port, SDD_SERVICE_PORT: port, SELF: `http://x:${port}` });
      expect(seen.env).not.toHaveProperty("HOME");
      expect(seen.alive).toEqual([true, true]);
      expect(pids().map(isAlive)).toEqual([false, false]);
    }
    expect(fs.readFileSync(path.join(sandbox, "logs", "service.log"), "utf8")).toContain("listening");
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  }, 15_000);

  test("a service that ends early, does not exist or never gets ready is reported at once with its log", async () => {
    const began = performance.now();
    await expect(start({ start_argv: ["sh", "-c", "echo no database >&2; exit 3"] })).rejects.toThrow(/exit code 3 before it was ready.*\n.*no database/s);
    await expect(start({ start_argv: ["no-such-program-xyz"] })).rejects.toThrow(/could not be started/);
    expect(performance.now() - began).toBeLessThan(3_000);
    const err = await start({ start_argv: ["sleep", "30"], readiness_url: undefined, readiness_tcp_port: true, ready_timeout_ms: 500 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceHarnessError);
    expect(err).toMatchObject({ timedOut: true });
  });

  test("ready means 2xx or 3xx, a redirect is not followed, and a proxy of the environment is not used", async () => {
    const answering = (status: number) => ["bun", "-e", `Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response("", { status: ${status}, headers: { location: "http://127.0.0.1:1/" } }) })`];
    const proxy = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = "http://127.0.0.1:1";
    try {
      expect(await start({ start_argv: answering(302) }, async ({ port }) => port > 0)).toBe(true);
      await expect(start({ start_argv: answering(503), ready_timeout_ms: 700 })).rejects.toThrow(/not ready after 700 ms/);
    } finally {
      if (proxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = proxy;
    }
  });

  test("Ctrl-C ends the service too, and then this program", async () => {
    const module = path.resolve(import.meta.dir, "../src/goal/service-harness.ts");
    write(sandbox, {
      "run.ts": `import { withServiceHarness } from ${JSON.stringify(module)};
        await withServiceHarness({ spec: { start_argv: ["bun", "server.ts"], readiness_url: "http://127.0.0.1:\${PORT}/" }, cwd: ".", env: process.env as Record<string, string>, logPath: "run.log" }, async () => { console.log("up"); await Bun.sleep(30_000); });`,
    });
    const proc = Bun.spawn(["bun", "run.ts"], { cwd: sandbox, env: { ...process.env, PIDS: path.join(sandbox, "pids.json") }, stdout: "pipe", stderr: "ignore" });
    await proc.stdout.getReader().read();
    proc.kill("SIGINT");
    await proc.exited;
    expect(proc.signalCode).toBe("SIGINT");
    for (let i = 0; i < 50 && pids().some(isAlive); i++) await Bun.sleep(20);
    expect(pids().map(isAlive)).toEqual([false, false]);
  });
});

describe("Verification next to a service", () => {
  /** Asks the service and writes a report about what it was given itself. */
  const CHECK = `
    const [port, out] = process.argv.slice(2);
    const { PORT, SDD_SERVICE_PORT, SDD_SERVICE_URL, SDD_SERVICE_READINESS_URL, SDD_TRUTH_MAP_PATH, TARGET } = process.env;
    const answered = SDD_SERVICE_URL === "http://127.0.0.1:" + port && SDD_SERVICE_READINESS_URL === "http://127.0.0.1:" + port + "/health" && (await fetch(SDD_SERVICE_URL + "/health")).ok && port === PORT && port === SDD_SERVICE_PORT && TARGET === "at " + port;
    const map = SDD_TRUTH_MAP_PATH ? await Bun.file(SDD_TRUTH_MAP_PATH).text() : "";
    await Bun.write(out, JSON.stringify({ executed: 1, failed: answered && map === "# Truth\\n" ? 0 : 1 }));
  `;
  const verify = (candidateSha: string, binding: Record<string, unknown> = {}, kind: VerificationKind = "qa_browser") => {
    const spec = specWith(kind);
    const plan = planWith(spec, {
      argv: ["bun", "check.ts", "${PORT}", "out.json"], env_values: { TARGET: "at ${PORT}" }, reporter: { kind: "json-summary", output_path: "out.json" }, pinned_checkers: pinCheckerBlobs(dir, ["check.ts"]),
      service_harness: { start_argv: ["bun", "server.ts"], readiness_url: "http://127.0.0.1:${PORT}/health" }, ...binding,
    });
    return verifyCandidateOutcomes({ rootDir: dir, store, spec, specSha: computeGoalSpecSha(spec), plan, verificationPlanSha: computeVerificationPlanSha(plan), planRevision: 1, candidateSha, runId: RUN, now });
  };
  const files = { "check.ts": CHECK, "server.ts": `Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response("ok") }); console.log("served");`, ".sdd/truth-map.md": "# Truth\n" };

  test("the check gets port, address and truth map, and a proof is reused only when the plan says so", async () => {
    const sha = commit(files);
    const first = await verify(sha);
    expect(first.proofs[0]).toMatchObject({ verdict: "PASS", reusedFromCache: false });
    const log = String(first.proofs[0].details.serviceLog);
    expect(path.relative(path.join(store.stateDir, "logs"), log)).toMatch(/^service-g-OUT-1-2026-12-01T00-00-00\.000Z\.log$/);
    expect(fs.readFileSync(log, "utf8")).toContain("served");
    expect((await verify(sha)).proofs[0].reusedFromCache).toBe(false);
    expect((await verify(sha, { cacheable_by_tree: true })).proofs[0].reusedFromCache).toBe(false);
    expect((await verify(sha, { cacheable_by_tree: true })).proofs[0].reusedFromCache).toBe(true);
  });

  test("a service that does not start is a failed outcome that says why, and one that is only slow is inconclusive", async () => {
    const sha = commit({ ...files, "server.ts": `console.error("no such table"); process.exit(1);` });
    const failed = await verify(sha);
    expect(failed).toMatchObject({ ok: false, status: "FAILED" });
    expect(failed.proofs[0].summary).toMatch(/exit code 1 before it was ready[^]*no such table/);
    expect(failed.proofs[0]).toMatchObject({ testsExecuted: 0, details: { exitCode: 126 } });
    expect((await verify(sha, { service_harness: { start_argv: ["sleep", "30"], readiness_tcp_port: true, ready_timeout_ms: 500 } })).status).toBe("INCONCLUSIVE");
  });

  test("a truth map that is a symlink stops the verification before anything runs", async () => {
    write(sandbox, { "elsewhere.md": "# Truth\n" });
    write(dir, files);
    fs.rmSync(path.join(dir, ".sdd/truth-map.md"));
    fs.symlinkSync(path.join(sandbox, "elsewhere.md"), path.join(dir, ".sdd/truth-map.md"));
    const ran = path.join(sandbox, "ran");
    const sha = commit({});
    const harness = { start_argv: ["touch", ran], readiness_tcp_port: true };
    await expect(verify(sha, { service_harness: harness })).rejects.toThrow(/symlink/);
    await expect(verify(sha, { service_harness: undefined, argv: ["touch", ran] }, "data_reconcile")).rejects.toThrow(/symlink/);
    await expect(verify(sha, { service_harness: harness }, "command")).rejects.toThrow(/symlink/);
    expect(fs.existsSync(ran)).toBe(false);
    expect(git(dir, "worktree", "list").split("\n")).toHaveLength(1);
  });
});

// --- Group observer -------------------------------------------------------------------------------------------------

describe("Group observer", () => {
  const evaluate = (over: Partial<EvaluateGroupTrajectoryOptions>) =>
    evaluateGroupTrajectory({
      store, goalId: "g", runId: RUN, planRevision: 1, group: { id: "a", title: "A", engine: "direct-fix", objective: "Add totals", outcome_ids: ["OUT-1"] },
      mode: "fast_path", repairsUsed: 0, maxRepairs: 2, failureHistory: [], workDir: dir, now, ...over,
    });
  const says = (decision: unknown) => agent(() => answer({ summary: "cut", rawOutput: `I think {so}.\n\`\`\`json\n${JSON.stringify(decision)}\n\`\`\`` }));

  test("fast_path asks nobody and writes nothing while nothing fails, or something fails for the first time", async () => {
    const driver = says({ action: "escalate_human", reason: "x" });
    expect(await evaluate({ driver })).toEqual({ action: "continue", reason: "fast_path: clean trajectory", invokedLlm: false });
    expect(await evaluate({ driver, failureHistory: ["OUT-1 failed"] })).toMatchObject({ action: "continue", invokedLlm: false });
    expect(await evaluate({ driver, mode: "adaptive" })).toMatchObject({ action: "continue", invokedLlm: false });
    expect(driver.briefs).toHaveLength(0);
    expect(store.listObserverEvents(RUN)).toEqual([]);
    // Two failures, a repair, or a mode that always asks
    for (const over of [{ failureHistory: ["one", "two"] }, { failureHistory: ["one"], repairsUsed: 1 }, { mode: "every_step" as const }]) expect(await evaluate({ driver, ...over })).toMatchObject({ action: "escalate_human", invokedLlm: true });
    expect(driver.briefs).toHaveLength(3);
  });

  test("the same failure after a repair goes to a person without a call; progress does not", async () => {
    const driver = says({ action: "continue", reason: "fewer failures" });
    const failure = (at: string, sha: string, port: number, count: number) => `\u001b[31m${at} ${count} tests failed\u001b[0m in 1.${count}s at ${sha}\n  http://127.0.0.1:${port}/x`;
    const history = [failure("2026-12-01T10:00:00Z", "a1b2c3d4", 5001, 3), failure("2026-12-02T11:30:00Z", "ffee1234", 6002, 3)];
    for (const mode of ["fast_path", "adaptive", "every_step"] as const) {
      expect(await evaluate({ driver, mode, repairsUsed: 1, failureHistory: ["other", ...history] })).toEqual({
        action: "escalate_human", reason: "Repeated identical failure across repair attempts; pausing to prevent budget burn.", invokedLlm: false,
      });
    }
    expect(driver.briefs).toHaveLength(0);
    expect(store.listObserverEvents(RUN)).toMatchObject([{ mode: "fast_path", action: "escalate_human", invokedLlm: false, createdAt: NOW }, { mode: "adaptive" }, { mode: "every_step" }]);

    expect(await evaluate({ driver, repairsUsed: 1, failureHistory: [history[0], failure("2026-12-02T11:30:00Z", "ffee1234", 6002, 2)] })).toMatchObject({ action: "continue", invokedLlm: true });
    expect(await evaluate({ driver, repairsUsed: 0, failureHistory: history })).toMatchObject({ invokedLlm: true });
    expect(await evaluate({ driver, repairsUsed: 1, failureHistory: [" ", ""] })).toMatchObject({ invokedLlm: true });
  });

  test("adaptive asks the driver, and what it says is cleaned, kept and returned", async () => {
    const hint = says({ action: "inject_hint", reason: "It reads\nthe wrong \u001b[31mtable\u0007", hint: "Read orders\u0000, not order_items", suggestedPlanAdjustment: "Split the group" });
    const decision = { action: "inject_hint", reason: "It reads the wrong table", hint: "Read orders, not order_items", suggestedPlanAdjustment: "Split the group", invokedLlm: true } as const;
    expect(await evaluate({ driver: hint, mode: "adaptive", failureHistory: ["OUT-1 failed"] })).toEqual(decision);
    expect(hint.briefs[0]).toMatchObject({ role: "observer", taskId: "a", accessMode: "readonly", cwd: dir });
    expect(JSON.stringify(hint.briefs[0].inlineContext)).toContain("OUT-1 failed");
    expect(await evaluate({ driver: says({ action: "escalate_human", reason: "The check is wrong" }), mode: "adaptive", repairsUsed: 1 })).toEqual({ action: "escalate_human", reason: "The check is wrong", invokedLlm: true });
    expect(store.listObserverEvents(RUN, { groupId: "a" })).toMatchObject([decision, { action: "escalate_human", hint: null, suggestedPlanAdjustment: null }]);
  });

  test("an answer without a usable decision, or a failed call, lets the group go on; what the driver throws is thrown on", async () => {
    const ask = (driver: WorkerDriver) => evaluate({ driver, mode: "every_step" });
    for (const text of ["no idea", '{"action":"approve_plan","reason":"x"}', '{"action":"inject_hint","reason":"x"}', '{"action":"escalate_human"', "[]"]) {
      expect(await ask(agent(() => answer({ rawOutput: text })))).toEqual({ action: "continue", reason: "observer returned unparseable output", invokedLlm: true });
    }
    expect(await ask(agent(() => answer({ ok: false, error: "rate limit" })))).toEqual({ action: "continue", reason: "observer call failed: rate limit", invokedLlm: true });
    expect(await evaluate({ mode: "every_step" })).toMatchObject({ action: "continue", invokedLlm: false });
    await expect(ask(agent(() => { throw new Error("no money left"); }))).rejects.toThrow("no money left");
  });
});

// --- Conflict resolver ----------------------------------------------------------------------------------------------

describe("Conflict resolver", () => {
  const BASE = "export const total = 1;\n";
  let ours: string;
  let theirs: string;
  let bases: string;

  /** Two commits on top of one, which leaves the branches `main` and `lane`. */
  const diverge = (base: Record<string, string>, main: Record<string, string>, lane: Record<string, string>) => {
    commit(base);
    git(dir, "branch", "-f", "lane");
    ours = commit(main);
    git(dir, "switch", "-q", "lane");
    theirs = commit(lane);
    git(dir, "switch", "-q", "main");
  };
  let diverged: { folder: string; ours: string; theirs: string } | undefined;
  afterAll(() => diverged && fs.rmSync(diverged.folder, { recursive: true, force: true }));
  beforeEach(() => {
    bases = path.join(sandbox, "conflicts");
    if (diverged) {
      ({ ours, theirs } = diverged);
      fs.rmSync(dir, { recursive: true });
      return fs.cpSync(diverged.folder, dir, { recursive: true });
    }
    diverge({ "src/a.ts": BASE, "src/b.ts": "b\n", "other.md": "x\n" }, { "src/a.ts": "export const total = 2;\n" }, { "src/a.ts": "export const total = 3;\n", "src/b.ts": "lane\n" });
    diverged = { folder: fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-slice4-diverged-")), ours, theirs };
    fs.cpSync(dir, diverged.folder, { recursive: true });
  });

  const RESOLVED = { "src/a.ts": "export const total = 2 + 3;\n" };
  const resolver = (files: Record<string, string> = RESOLVED, more: (cwd: string) => void = () => {}) =>
    agent((brief) => {
      write(brief.cwd, files);
      more(brief.cwd);
      return answer();
    });
  const reviewer = (over: Partial<WorkerResult> = {}) => agent(() => answer(over));
  const resolve = async (over: Partial<ResolveMergeConflictOptions> = {}) => {
    const result = await resolveMergeConflict({
      rootDir: dir, worktreesBaseDir: bases, runId: RUN, tag: "a", oursSha: ours, theirsSha: theirs, commitMessage: "Merge group a", allowedOutputPaths: ["src/**"], protectedPaths: ["src/pinned.ts"],
      initiativeId: "init-a", objective: "Raise the total", resolverDriver: resolver(), reviewerDriver: reviewer(), resolverVendor: "anthropic", reviewerVendor: "openai", ...over,
    });
    // Whatever came out: no branch moved, and nothing is left
    expect(git(dir, "rev-parse", "main", "lane").split("\n")).toEqual([ours, theirs]);
    expect(git(dir, "worktree", "list").split("\n")).toHaveLength(1);
    expect(fs.existsSync(bases) ? fs.readdirSync(bases) : []).toEqual([]);
    return result;
  };

  test("a resolved and reviewed conflict becomes a merge commit with exactly both parents", async () => {
    const [resolverDriver, reviewerDriver] = [resolver(), reviewer()];
    const result = await resolve({ resolverDriver, reviewerDriver });
    if (!result.ok) throw new Error(result.reason);
    expect(git(dir, "show", "-s", "--format=%P|%T|%s", result.commitSha)).toBe(`${ours} ${theirs}|${result.treeSha}|Merge group a`);
    expect(git(dir, "show", `${result.commitSha}:src/a.ts`)).toBe("export const total = 2 + 3;");
    expect(git(dir, "show", `${result.commitSha}:src/b.ts`)).toBe("lane");
    expect(result.resolvedFiles).toEqual(["src/a.ts"]);
    expect(resolverDriver.briefs).toMatchObject([{ role: "implementer", accessMode: "edit", outputPaths: ["src/**"] }]);
    expect(resolverDriver.briefs[0].objective).toContain("src/a.ts");
    expect(reviewerDriver.briefs).toMatchObject([{ role: "code_reviewer", accessMode: "readonly", expectStructuredVerdict: true }]);
    // The reviewer sees both sides and the result
    expect(reviewerDriver.briefs[0].inlineContext?.[0].content).toMatch(/^-export const total = 2;[^]*^-export const total = 3;[^]*^\+export const total = 2 \+ 3;/m);
  });

  test("the same vendor may not review, unless that was allowed", async () => {
    const resolverDriver = resolver();
    expect(await resolve({ resolverDriver, reviewerVendor: "anthropic" })).toMatchObject({ ok: false, code: "cross_vendor_required" });
    expect(resolverDriver.briefs).toHaveLength(0);
    expect(await resolve({ resolverDriver, reviewerVendor: "anthropic", allowSameVendorReview: true, reviewerDriver: reviewer({ issues: [{ id: "REV-1", axis: "standards", severity: "warning", description: "d", evidence: "e", status: "open" }] }) })).toMatchObject({ ok: true });
  });

  test("no agent is asked without a conflict, for a commit that is not there, or for a file that no agent may resolve", async () => {
    const resolverDriver = resolver();
    expect(await resolve({ resolverDriver, theirsSha: `${ours}~1` })).toMatchObject({ code: "not_conflicted" });
    expect(await resolve({ resolverDriver, theirsSha: "0".repeat(40) })).toMatchObject({ code: "git_error" });
    expect(await resolve({ resolverDriver, allowedOutputPaths: ["docs/**"] })).toMatchObject({ code: "scope_violation" });
    diverge({ "package.json": "{}\n" }, { "package.json": '{"a":1}\n' }, { "package.json": '{"b":1}\n' });
    expect(await resolve({ resolverDriver, allowedOutputPaths: ["**"] })).toMatchObject({ code: "scope_violation", reason: expect.stringContaining("package.json") });
    expect(resolverDriver.briefs).toHaveLength(0);
  });

  test("leftover markers, an untouched conflict and a failed or disobedient resolver are refused before the review", async () => {
    const reviewerDriver = reviewer();
    const attempt = (resolverDriver: WorkerDriver) => resolve({ resolverDriver, reviewerDriver });
    expect(await attempt(resolver({ "src/a.ts": "<<<<<<< HEAD\nx\n", "src/m.ts": "x\n=======\ny\n", "src/n.ts": "x\n>>>>>>> lane\n", "src/fine.ts": "// <<<<<<< \nconst x = '=======';\n" }, (cwd) => git(cwd, "add", "-A")))).toEqual({
      ok: false, code: "markers_remain", reason: "Conflict markers are left in src/a.ts, src/m.ts, src/n.ts.",
    });
    expect(await attempt(resolver({}))).toMatchObject({ code: "markers_remain" });
    expect(await attempt(agent(() => answer({ ok: false, error: "gave up" })))).toMatchObject({ code: "resolver_failed", reason: expect.stringContaining("gave up") });
    expect(await attempt(resolver(RESOLVED, (cwd) => git(cwd, "commit", "-qam", "mine")))).toMatchObject({ code: "resolver_failed" });
    expect(reviewerDriver.briefs).toHaveLength(0);
    await expect(attempt(agent(() => { throw new Error("no money left"); }))).rejects.toThrow("no money left");
    expect(fs.readdirSync(bases)).toEqual([]);
  });

  test("a file that one side deleted is resolved only when somebody decided it", async () => {
    git(dir, "switch", "-q", "lane");
    git(dir, "rm", "-q", "src/a.ts");
    theirs = commit({});
    git(dir, "switch", "-q", "main");
    expect(await resolve({ resolverDriver: resolver({}) })).toMatchObject({ code: "markers_remain" });
    expect(await resolve({ resolverDriver: resolver({}, (cwd) => git(cwd, "add", "src/a.ts")) })).toMatchObject({ ok: true });
  });

  test("protected files, files out of scope and links are refused, also when one side is put back", async () => {
    const reviewerDriver = reviewer();
    const attempt = (files: Record<string, string>, more?: (cwd: string) => void) => resolve({ resolverDriver: resolver({ ...RESOLVED, ...files }, more), reviewerDriver, allowedOutputPaths: ["src/a.ts", "src/pinned.ts", "package.json", "link"] });
    const refused = [".sdd/constitution.md", ".claude/settings.json", ".mcp.json", "package.json", "bun.lock", "src/pinned.ts", "other.md", ".sdd/initiatives/init-a/spec.md"];
    const result = await attempt(Object.fromEntries(refused.map((file) => [file, "changed\n"])), (cwd) => fs.symlinkSync("/etc/hosts", path.join(cwd, "link")));
    if (result.ok) throw new Error("was not refused");
    expect(result.code).toBe("scope_violation");
    for (const file of refused) expect(result.reason).toContain(`'${file}' is`);
    expect(result.reason).toContain("'link' is a symlink");
    expect(result.reason).not.toContain("src/a.ts");
    // As it was in "ours", so it differs from one parent only. But git had merged the other side's change
    expect(await attempt({ "src/b.ts": "b\n" })).toMatchObject({ code: "scope_violation", reason: expect.stringContaining("src/b.ts") });
    expect(reviewerDriver.briefs).toHaveLength(0);
  });

  test("a reviewer that says no, or names a blocking issue, refuses the resolution", async () => {
    const issue = { id: "REV-1", axis: "standards", severity: "blocking", description: "It lost the 3", evidence: "src/a.ts:1", status: "open" } as const;
    expect(await resolve({ reviewerDriver: reviewer({ ok: false, summary: "no" }) })).toMatchObject({ code: "review_rejected" });
    expect(await resolve({ reviewerDriver: reviewer({ issues: [issue] }) })).toMatchObject({ code: "review_rejected", reason: expect.stringContaining("It lost the 3") });
  });

  test("P0 #4: explicit mergeBaseSha preserves base-branch reverts after a parent squash merge", async () => {
    // M0 -> A1 (edits line1) -> B1 (edits line5); main gets squash of A1, then reverts line1 AND edits line5
    const m0 = commit({ "src/a.ts": "line1\nline2\nline3\nline4\nline5\n" });
    git(dir, "checkout", "-qb", "stack-p0");
    const a1 = commit({ "src/a.ts": "line1-A\nline2\nline3\nline4\nline5\n" });
    const b1 = commit({ "src/a.ts": "line1-A\nline2\nline3\nline4\nline5-B\n" });
    git(dir, "checkout", "-q", "main");
    git(dir, "reset", "--hard", m0);
    commit({ "src/a.ts": "line1-A\nline2\nline3\nline4\nline5\n" }); // squash of A1
    const m2 = commit({ "src/a.ts": "line1\nline2\nline3\nline4\nline5-main\n" }); // revert line1 + conflict line5
    let sawDuringResolution = "";
    const result = await resolveMergeConflict({
      rootDir: dir,
      worktreesBaseDir: bases,
      runId: RUN,
      tag: "p0-squash-revert",
      oursSha: b1,
      theirsSha: m2,
      mergeBaseSha: a1,
      commitMessage: "Merge main into stacked B",
      allowedOutputPaths: ["src/**"],
      protectedPaths: ["src/pinned.ts"],
      initiativeId: "init-a",
      objective: "Preserve main revert while resolving line5",
      resolverDriver: agent((brief) => {
        sawDuringResolution = fs.readFileSync(path.join(brief.cwd, "src/a.ts"), "utf8");
        fs.writeFileSync(path.join(brief.cwd, "src/a.ts"), sawDuringResolution.replace(/<<<<<<<[\s\S]*>>>>>>>[^\n]*/, "line5-B-and-main"));
        return { ok: true, summary: "resolved", durationMs: 1, issues: [] };
      }),
      reviewerDriver: reviewer(),
      resolverVendor: "anthropic",
      reviewerVendor: "openai",
    });
    expect(sawDuringResolution).toMatch(/^line1\n/); // NOT line1-A!
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error("expected ok");
    expect(git(dir, "show", `${result.commitSha}:src/a.ts`)).toBe("line1\nline2\nline3\nline4\nline5-B-and-main");
  });
});

describe("Live E2E Run regressions", () => {
  test("parseJunitXmlReport unescapes XML entities in testcase names so test_ids match exactly", () => {
    const xml = `<testsuites><testsuite tests="2" failures="0"><testcase name="reserveStock rejects qty &lt;= 0 &amp; keeps &apos;stock&apos;"/><testcase name="maps A -&gt; &quot;B&quot;"/></testsuite></testsuites>`;
    const parsed = parseJunitXmlReport(xml);
    expect(parsed.executedIds).toEqual([`reserveStock rejects qty <= 0 & keeps 'stock'`, `maps A -> "B"`]);
    expect(parsed.passed).toBe(2);
  });

  test("isSandboxNetworkError catches loopback port and local TCP listener restrictions", () => {
    expect(isSandboxNetworkError("Bun could not bind a loopback port in this environment")).toBe(true);
    expect(isSandboxNetworkError("Bun could not open a loopback listener")).toBe(true);
    expect(isSandboxNetworkError("A working local TCP listener is missing from the verification environment")).toBe(true);
    expect(isSandboxNetworkError("AssertionError: expected 200 to equal 400")).toBe(false);
  });
});
