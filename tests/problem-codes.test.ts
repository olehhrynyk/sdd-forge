import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexCliDriver, evaluateLiveDriverOutcome } from "../src/factory/drivers/index.ts";
import { evaluateIncidentRecurrence, INCIDENTS_LEDGER_REL_PATH, readIncidents, recordRunProblems } from "../src/factory/incidents.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { agentProblem, isStage, type Problem, PROBLEMS, scopeProblem, STAGES } from "../src/factory/problems.ts";
import { classifyWorkerFailure } from "../src/factory/reliability.ts";
import { persistContext, rejectGate } from "../src/factory/state-machine.ts";
import type { FactoryRunResult, WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const temp: string[] = [];
afterEach(() => {
  while (temp.length > 0) fs.rmSync(temp.pop()!, { recursive: true, force: true });
});
function tempDir(): string {
  temp.push(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-problems-")));
  return temp.at(-1)!;
}

const step = (action: string, verdict: "PASS" | "FAIL" | "BLOCKED", problem?: Problem, summary = "sum.test.ts failed") => ({
  timestamp: "2026-12-23T08:00:00.000Z", step: 1, action, role: "implementer", model: "m", verdict, durationMs: 1, summary, problem,
});
const run = (status: FactoryRunResult["status"], problem: Problem | null | undefined, ...timeline: ReturnType<typeof step>[]) => ({ runId: "r1", status, problem, blockedReason: "stopped", timeline });
/** What is recorded for a run, as `code@stage`. */
function recorded(result: ReturnType<typeof run>): string[] {
  const dir = tempDir();
  recordRunProblems(dir, { initiativeId: "shop-7", result });
  return readIncidents(dir).map((i) => `${i.code}@${i.stage ?? "-"}`);
}

describe("What is recorded for a run", () => {
  const tests: Problem = { code: "tests-failed", stage: "implementation" };

  test("each failure once, and why it stopped when no step says so", () => {
    expect(recorded(run("BLOCKED", tests, step("GATE", "FAIL", tests), step("GATE", "FAIL", tests)))).toEqual(["tests-failed@implementation"]);
    expect(recorded(run("STALLED", { code: "stalled", stage: "validation" }, step("GATE", "FAIL", tests)))).toEqual(["tests-failed@implementation", "stalled@validation"]);
    expect(recorded(run("BUDGET_EXCEEDED", { code: "budget", stage: "planning" }))).toEqual(["budget@planning"]);
    // Repaired on the way
    expect(recorded(run("DONE", undefined, step("GATE", "FAIL", tests), step("GATE", "PASS")))).toEqual(["tests-failed@implementation"]);
  });

  test("nothing for a run that ended as planned, or that a person stopped", () => {
    for (const status of ["DONE", "NO_CHANGE", "DRY_RUN", "PAUSED_AT_GATE", "PAUSED_FOR_ANSWERS"] as const) expect(recorded(run(status, undefined))).toEqual([]);
    expect(recorded(run("BLOCKED", null))).toEqual([]);
  });

  test("a forgotten or unknown code is `other`, never lost and never written as it is", () => {
    expect(recorded(run("BLOCKED", undefined, step("NEW_STEP", "BLOCKED")))).toEqual(["other@-"]);
    expect(recorded(run("BLOCKED", { code: "customers_eu.sql", stage: "acme/orders" } as never))).toEqual(["other@-"]);
  });

  test("records name the version, old ones without a code are still read, and a stop is no pattern to learn from", () => {
    const dir = tempDir();
    recordRunProblems(dir, { initiativeId: "a", result: run("STALLED", { code: "stalled", stage: "validation" }) });
    recordRunProblems(dir, { initiativeId: "a", result: { ...run("STALLED", { code: "stalled", stage: "validation" }), runId: "r2" } });
    fs.appendFileSync(path.join(dir, INCIDENTS_LEDGER_REL_PATH), `${JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", run_id: "old", initiative_id: "a", kind: "fix_cycle", failure_class: "X", fp: "1", layer: "Loop", subsystem: "s", sample: "t" })}\n`);
    const entries = readIncidents(dir);
    expect(entries.map((e) => [e.code, e.version])).toEqual([["stalled", expect.stringMatching(/^\d+\.\d+\.\d+/)], ["stalled", expect.any(String)], ["other", undefined]] as never);
    expect(evaluateIncidentRecurrence(entries, { minRuns: 2 }).recurring).toEqual([]);

    // Whatever was put into the file by hand
    const file = path.join(dir, INCIDENTS_LEDGER_REL_PATH);
    const line = JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0]);
    fs.writeFileSync(file, `${JSON.stringify({ ...line, code: "acme", stage: "orders.sql", version: "acme/orders.sql" })}\n`);
    expect(readIncidents(dir)[0]).toMatchObject({ code: "other" });
    expect(readIncidents(dir)[0]).not.toContainAnyKeys(["stage", "version"]);
  });
});

describe("Which code a failed agent gets", () => {
  const blocking = [{ id: "1", axis: "spec", severity: "blocking", description: "d", evidence: "e", status: "open" }] as WorkerResult["issues"];

  test("tells a reviewer's no from an agent that did not get that far", () => {
    expect(agentProblem({ failureKind: "defect", issues: blocking })).toBe("review-blocked");
    expect(agentProblem({ failureKind: "defect", issues: blocking }, "verify-failed")).toBe("verify-failed");
    expect(agentProblem({ failureKind: "defect", issues: [] })).toBe("agent-failed");
    expect(agentProblem({ failureKind: "timeout", issues: blocking })).toBe("agent-timeout");
    expect(agentProblem({ failureKind: "environment" })).toBe("environment");
    // It was the run that had no time left, not the agent that took too long
    expect(agentProblem({ failureKind: "timeout", outOfTime: true })).toBe("budget");
  });

  test("a program that is missing inside a container is the environment's failure", () => {
    expect(classifyWorkerFailure('OCI runtime exec failed: exec: "codex": executable file not found in $PATH: unknown', 127)).toBe("environment");
  });

  test("a possible secret in an allowed file is a failed check, not a file outside the task", () => {
    expect(scopeProblem([{ kind: "secret_leak" }])).toBe("check-failed");
    expect(scopeProblem([])).toBe("check-failed"); // The comment policy or the size limit
    expect(scopeProblem([{ kind: "secret_leak" }, { kind: "out_of_scope" }])).toBe("out-of-scope");
  });

  test("an answer without a verdict is the agent's failure, not the environment's", () => {
    const outcome = evaluateLiveDriverOutcome({ driverLabel: "x", exitCode: 0, summaryText: "Looks good to me!", defaultAxis: "spec", expectStructuredVerdict: true });
    expect(outcome.failureKind).toBe("environment"); // As before: the run may be repeated
    expect(agentProblem(outcome)).toBe("agent-failed");
    const login = evaluateLiveDriverOutcome({ driverLabel: "x", exitCode: 1, summaryText: "", baseError: "HTTP 401", defaultAxis: "spec", expectStructuredVerdict: true });
    expect(agentProblem(login)).toBe("environment");
  });
});

describe("In a real run", () => {
  /** A project with one task to build. `answer` plays the agents. */
  async function runWith(answer: (brief: WorkerBrief) => Partial<WorkerResult>, { driver, stage = "implementation", guard = false }: { driver?: WorkerDriver; stage?: string; guard?: boolean } = {}) {
    const dir = createTempStarterRepo("sdd-problem-run-");
    temp.push(dir);
    const { context } = loadProject(dir);
    context.stage = { ...context.stage, current: stage, status: "in_progress" };
    for (const gate of ["gate_2_requirements", "gate_3_spec", "gate_4_plan"]) context.gates[gate].status = "approved";
    context.tasks = [{ id: "T-01", title: "Build it", slice_type: "vertical_slice", seam: "mart", status: "ready", blocked_by: [], output_paths: ["src/mart.ts"], spec_refs: [] }];
    persistContext(dir, context);
    // The guard compares with the last commit
    if (guard) for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-qm", "start"]]) runCommand(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
    const result = await runFactory({
      rootDir: dir,
      driverId: "mock",
      driver: driver ?? { id: "mock", dispatch: async (brief) => ({ ok: true, summary: "ok", durationMs: 1, ...answer(brief) }) },
      enforceStageGatekeepers: false,
      enforceDiffScope: guard,
      maxSteps: 12,
    });
    return { result, codes: readIncidents(dir).map((i) => `${i.code}@${i.stage}`) };
  }

  test("an implementer that crashes", async () => {
    const { result, codes } = await runWith((b) => (b.role === "implementer" ? { ok: false, error: "boom", failureKind: "defect" } : {}));
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "agent-failed", stage: "implementation" } });
    expect(codes).toEqual(["agent-failed@implementation"]);
  }, 30_000);

  test("a reviewer that never agrees", async () => {
    const no = { ok: false, failureKind: "defect", issues: [{ id: "S-1", axis: "spec", severity: "blocking", description: "wrong total", evidence: "src/mart.ts:1", status: "open" }] } as const;
    const { result, codes } = await runWith((b) => (b.role === "reviewer_spec" ? { ...no, issues: [...no.issues] } : {}));
    expect(result.problem).toEqual({ code: "repair-gave-up", stage: "validation" });
    // Each round is kept, with its own text. Counting is by run
    expect(new Set(codes)).toEqual(new Set(["review-blocked@validation", "repair-gave-up@validation"]));
  }, 30_000);

  test("a reviewer that writes: the stage is the review, although the state still says implementation", async () => {
    const { result, codes } = await runWith((b) => {
      if (b.role === "implementer") {
        fs.mkdirSync(path.join(b.cwd, "src"), { recursive: true });
        fs.writeFileSync(path.join(b.cwd, "src/mart.ts"), "export {};\n");
      }
      if (b.role === "reviewer_spec") fs.writeFileSync(path.join(b.cwd, "added-by-reviewer.ts"), "export {};\n");
      return {};
    }, { guard: true });
    expect(result.blockedReason).toContain("added-by-reviewer.ts");
    expect(result.problem).toEqual({ code: "out-of-scope", stage: "validation" });
    expect(codes).toEqual(["out-of-scope@validation"]);
  }, 30_000);

  test("a stage somebody made up does not get into the result", async () => {
    const { result } = await runWith(() => ({}), { stage: "acme/orders.sql" });
    expect(result.status).toBe("BLOCKED");
    expect(JSON.stringify([result.problem, result.timeline.map((e) => e.problem)])).not.toContain("acme");
  }, 30_000);

  test("an agent whose program is not installed stops the run and is recorded, instead of crashing it", async () => {
    const before = process.env.SDD_CODEX_BIN;
    process.env.SDD_CODEX_BIN = "/nonexistent/codex";
    try {
      const { result, codes } = await runWith(() => ({}), { driver: new CodexCliDriver() });
      expect(result).toMatchObject({ problem: { code: "environment", stage: "implementation" }, blockedReason: expect.stringContaining("'/nonexistent/codex' was not found. Install it") });
      expect(codes).toEqual(["environment@implementation"]);
      expect(result.totalUsage?.totalTokens ?? 0).toBe(0); // Nobody worked
      // Outside the Factory it stays an error: `evolve` would take an answer for "no ideas"
      const brief = { runId: "x", role: "advocate", stage: "x", model: "m", effort: "low", cwd: tempDir(), workerPreamblePath: "x", pointers: [], objective: "x", timeoutMs: 1000 };
      expect(new CodexCliDriver().dispatch(brief)).rejects.toThrow("posix_spawn");
    } finally {
      if (before === undefined) delete process.env.SDD_CODEX_BIN;
      else process.env.SDD_CODEX_BIN = before;
    }
  }, 30_000);

  test("a person who rejects", () => {
    const dir = createTempStarterRepo("sdd-problem-reject-");
    temp.push(dir);
    const { context } = loadProject(dir);
    context.stage = { ...context.stage, current: "requirements", status: "awaiting_gate" };
    persistContext(dir, context);
    rejectGate(dir, "gate_2_requirements", "Ann", "not like this");
    expect(readIncidents(dir)).toMatchObject([{ code: "rejected-by-person", stage: "requirements" }]);
  });
});

/** Where a failed step or a stop has no code. */
function placesWithoutCode(source: string): { checked: number; missing: string[] } {
  const missing: string[] = [];
  let checked = 0;
  // An object ends where a line closes it with the indentation it started with
  for (const m of source.matchAll(/^( *)(?:.*(?:push\(|return |=> \())?\{$/gm)) {
    const object = source.slice(m.index, source.indexOf(`\n${m[1]}}`, m.index));
    const own = object.split("\n").filter((line) => line.startsWith(`${m[1]}  `) && !line.startsWith(`${m[1]}   `)).join("\n");
    const isStep = /^\s*verdict: .*"(?:FAIL|BLOCKED)"/m.test(own) && /^\s*durationMs: /m.test(own);
    // Every status but the ones a run is meant to end with, so that a new one counts as well
    const ends = [...(/^\s*status:(?:.*,$|\n(?:.*\n)*?.*,$)/m.exec(object)?.[0] ?? "").matchAll(/"([A-Z_]+)"/g)].map((s) => s[1]);
    const isStop = /^\s*fixCyclesUsed/m.test(own) && ends.some((status) => !["DONE", "NO_CHANGE", "DRY_RUN", "PAUSED_AT_GATE", "PAUSED_FOR_ANSWERS"].includes(status));
    if (!isStep && !isStop) continue;
    checked++;
    if (!/^\s*problem: (?!undefined,)/m.test(own)) missing.push(object.trim().slice(0, 200));
  }
  for (const line of source.split("\n")) {
    if (!/(?:push\(|return )\{.*(?:verdict: "(?:FAIL|BLOCKED)"|status: "(?:BLOCKED|STALLED|ENVIRONMENT_FAILURE|BUDGET_EXCEEDED)").*\}/.test(line)) continue;
    checked++;
    if (!/ problem: \{/.test(line)) missing.push(line.trim().slice(0, 200));
  }
  return { checked, missing };
}

test("every place that fails a step or stops a run says why", () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, "src/factory/orchestrator.ts"), "utf8");
  const { checked, missing } = placesWithoutCode(source);
  expect(missing).toEqual([]);
  expect(checked).toBeGreaterThan(65);
  // The check itself: take any one of them away, or say `undefined`
  const codes = [...source.matchAll(/^ *problem: .*,\n/gm)].filter((m) => !/failureClass/.test(source.slice(m.index - 90, m.index)));
  for (const m of codes) {
    const without = (text: string) => placesWithoutCode(source.slice(0, m.index) + text + source.slice(m.index + m[0].length)).missing.length;
    expect({ code: m[0].trim(), found: [without(""), without("      problem: undefined,\n".replace(/^ */, /^ */.exec(m[0])![0]))] }).toEqual({ code: m[0].trim(), found: [1, 1] });
  }
  expect(codes.length).toBeGreaterThan(65);
  expect(placesWithoutCode('  return { runId, status: "STALLED", fixCyclesUsed: 0 };').missing).toHaveLength(1);
  expect(placesWithoutCode('  return {\n    status: "SOMETHING_NEW",\n    fixCyclesUsed,\n  };').missing).toHaveLength(1);
});

test("codes and stages are safe to say aloud", () => {
  for (const [code, text] of Object.entries(PROBLEMS)) expect({ code, ok: /^[a-z]+(?:-[a-z]+)*$/.test(code) && text.endsWith(".") }).toEqual({ code, ok: true });
  const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas/context.schema.json"), "utf8"));
  expect(schema.properties.stage.properties.current.enum).toEqual([...STAGES]);
  expect(isStage("acme")).toBe(false);
});

describe("The version", () => {
  /** The files `frameworkBuild` needs, as an installed copy. */
  function install(files: Record<string, string> = {}): string {
    const dir = tempDir();
    for (const file of ["package.json", "src/framework.ts", "src/run-command.ts", "src/output-file.ts"]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, file), path.join(dir, file));
    }
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    return dir;
  }
  const build = (dir: string) => runCommand([process.execPath, "-e", 'console.log((await import("./src/framework.ts")).frameworkBuild())'], { cwd: dir }).stdout.toString().trim();

  test("names the commit of an installed copy and of a checkout, and never one of a repository around it", () => {
    expect(build(install({ ".bun-tag": "some-owner-sdd-forge-bc4419e" }))).toMatch(/^\d+\.\d+\.\d+ \(bc4419e\)$/);

    const around = install();
    const git = (...args: string[]) => runCommand(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: around }).stdout.toString().trim();
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "x");
    // As inside a Git hook
    const other = install();
    runCommand(["git", "init", "-q"], { cwd: other });
    process.env.GIT_DIR = path.join(other, ".git");
    try {
      expect(build(around)).toMatch(/ \([0-9a-f]{7}\)$/);
    } finally {
      delete process.env.GIT_DIR;
    }
    expect(build(around)).toEndWith(` (${git("rev-parse", "HEAD").slice(0, 7)})`);
    const inside = path.join(around, "node_modules/sdd-forge");
    fs.cpSync(install(), inside, { recursive: true });
    expect(build(inside)).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
