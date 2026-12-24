import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { selectAffectedTestsForRepo } from "../src/affected-tests.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { computeDefectSignature } from "../src/factory/reliability.ts";
import { type HostCapacitySnapshot, probeHostCapacity, ResourceGovernor, type ResourceGovernorOptions } from "../src/factory/resource-governor.ts";
import { withServiceHarness } from "../src/goal/service-harness.ts";
import { onboardProject } from "../src/onboard.ts";
import { runToolCapability } from "../src/tools-runner.ts";

const GIB = 1024 ** 3;
const dirs: string[] = [];
const leaseBefore = process.env.SDD_HEAVY_LEASE_ID;

afterEach(() => {
  if (leaseBefore === undefined) delete process.env.SDD_HEAVY_LEASE_ID;
  else process.env.SDD_HEAVY_LEASE_ID = leaseBefore;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-smart-"));
  dirs.push(dir);
  write(dir, files);
  return dir;
}

function write(dir: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
}

const passing = (imports = ""): string => `${imports}\nimport { expect, test } from "bun:test";\ntest("t", () => expect(1).toBe(1));\n`;

/** b.ts imports a.ts, and c.ts stands alone. Each has a test. */
const REPO = {
  "src/a.ts": "export const a = 1;",
  "src/b.ts": 'import { a } from "./a.js";\nexport const b = a + 1;',
  "src/c.ts": "export const c = 3;",
  "tests/a.test.ts": passing('import "../src/a.ts";'),
  "tests/b.test.ts": passing('import { b } from "../src/b";\nvoid b;'),
  "tests/c.test.ts": passing('import "../src/c.ts";'),
};
const ALL = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"];

const toolsYaml = (entry: Record<string, unknown>): string =>
  Bun.YAML.stringify({ version: "0.1.0", capabilities: { test_runner: { kind: "cli", stages: ["implementation", "validation"], ...entry } } }, null, 2);

/** Prints what it was called with. */
const ECHO = `console.log(JSON.stringify({ args: process.argv.slice(2), limit: process.env.SDD_TEST_CONCURRENCY ?? null }));`;

const host = (over: Partial<HostCapacitySnapshot> = {}): HostCapacitySnapshot => ({
  platform: "darwin",
  enforcementTier: "host-unrestricted",
  cpuCores: 10,
  loadAvg1m: 1,
  totalMemoryBytes: 32 * GIB,
  availableMemoryBytes: 16 * GIB,
  memoryPressure: "normal",
  freeDiskBytes: 100 * GIB,
  sampledAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const governorOn = (over: Partial<HostCapacitySnapshot> = {}, opts: ResourceGovernorOptions = {}): ResourceGovernor =>
  new ResourceGovernor({ stateDir: tempDir(), pollIntervalMs: 20, probeHost: () => host(over), ...opts });

describe("selectAffectedTestsForRepo", () => {
  const select = (dir: string, changedFiles: string[], noE2e?: boolean) => selectAffectedTestsForRepo(dir, { changedFiles, noE2e });

  test("follows relative imports, also through other files", () => {
    const dir = tempDir(REPO);
    expect(select(dir, ["src/a.ts"])).toMatchObject({ tests: ["tests/a.test.ts", "tests/b.test.ts"], fallbackFull: false, totalTests: 3 });
    expect(select(dir, ["src/c.ts"])).toMatchObject({ tests: ["tests/c.test.ts"], fallbackFull: false });
    expect(select(dir, ["tests/b.test.ts"])).toMatchObject({ tests: ["tests/b.test.ts"], fallbackFull: false });
  });

  test("finds tests in other layouts, and those of a deleted file", () => {
    const dir = tempDir({
      "packages/ui/src/View.tsx": "export const View = () => <div>{1}</div>;",
      "packages/ui/src/View.spec.tsx": passing('import { View } from "./View";\nvoid View;'),
      "app/__tests__/page.test.js": passing('import "../page";'),
      "lib/x.test.mjs": passing('import "./gone.mjs";'),
      "node_modules/dep/dep.test.js": passing(),
    });
    expect(select(dir, ["packages/ui/src/View.tsx"]).tests).toEqual(["packages/ui/src/View.spec.tsx"]);
    expect(select(dir, ["app/page.ts"]).tests).toEqual(["app/__tests__/page.test.js"]);
    expect(select(dir, ["lib/gone.mjs"])).toMatchObject({ tests: ["lib/x.test.mjs"], fallbackFull: false, totalTests: 3 });
  });

  test.each(["package.json", "tsconfig.json", "bunfig.toml", "tests/helpers/db.ts", ".sdd/tools.yaml", "models/orders.sql", "config/app.yaml", "data/rows.json"])(
    "a change of %s affects everything",
    (file) => {
      expect(select(tempDir(REPO), ["src/c.ts", file])).toMatchObject({ tests: ALL, fallbackFull: true, reason: expect.stringContaining(file) });
    },
  );

  test("SDD's own records affect nothing, and without tests nothing can be told", () => {
    const dir = tempDir(REPO);
    const records = [".sdd/initiatives/x/context.yaml", ".sdd/audit/trail.json", ".sdd/goals/g/goal.yaml"];
    expect(select(dir, records)).toMatchObject({ tests: [], fallbackFull: false });
    expect(select(dir, ["src/c.ts", ...records]).tests).toEqual(["tests/c.test.ts"]);
    expect(select(tempDir({ "src/a.ts": "" }), ["src/a.ts"])).toMatchObject({ tests: [], fallbackFull: true });
  });

  test("a file that cannot be parsed does not stop the others, and slow suites can be left out", () => {
    const dir = tempDir({ ...REPO, "src/broken.ts": "export const = {{{", "tests/a-e2e.test.ts": passing('import "../src/a.ts";') });
    expect(select(dir, ["src/a.ts"]).tests).toContain("tests/a-e2e.test.ts");
    expect(select(dir, ["src/a.ts"], true).tests).toEqual(["tests/a.test.ts", "tests/b.test.ts"]);
  });
});

describe("runToolCapability with affected files", () => {
  const echoed = (outputTail: string): { args: string[]; limit: string | null } => JSON.parse(outputTail);

  test("affected_command gets the changed files and the base commit, and only when files changed", async () => {
    const dir = tempDir({ "echo.ts": ECHO, ".sdd/tools.yaml": toolsYaml({ command: "bun echo.ts all", affected_command: "bun echo.ts --base={base} {files} --list={files}" }) });
    const changedFiles = ["src/a.ts", "a b; touch pwned", "-x.ts"];
    const part = await runToolCapability(dir, "test_runner", { affected: { changedFiles, baseSha: "abc" } });
    expect(echoed(part.outputTail).args).toEqual(["--base=abc", "src/a.ts", "a b; touch pwned", "./-x.ts", "--list=src/a.ts,a b; touch pwned,./-x.ts"]);
    expect(part).toMatchObject({ ok: true, narrowed: true, command: expect.stringContaining("(3 changed files)") });

    for (const affected of [undefined, { changedFiles: [], baseSha: "abc" }, { changedFiles }]) { // The last one has no base for {base}
      const all = await runToolCapability(dir, "test_runner", { affected });
      expect(echoed(all.outputTail).args).toEqual(["all"]);
      expect(all.narrowed).toBeUndefined();
    }
  });

  test.skipIf(process.platform === "win32")("a file name is no command, also when affected_command needs a shell", async () => {
    const dir = tempDir({ "echo.ts": ECHO, ".sdd/tools.yaml": toolsYaml({ command: "bun echo.ts all", affected_command: "true && bun echo.ts {base} {files}" }) });
    const changedFiles = ["$(touch pwned).ts", "a'; touch pwned; '.ts"];
    const res = await runToolCapability(dir, "test_runner", { affected: { changedFiles, baseSha: "abc" } });
    expect(echoed(res.outputTail).args).toEqual(["abc", ...changedFiles]);
    expect(fs.existsSync(path.join(dir, "pwned"))).toBe(false);
  });

  test("`bun test` runs only the affected test files, or all when that cannot be told", async () => {
    const dir = tempDir({ ...REPO, ".sdd/tools.yaml": toolsYaml({ command: "bun test --timeout 5000" }) });
    const part = await runToolCapability(dir, "test_runner", { affected: { changedFiles: ["src/a.ts"] } });
    expect(part).toMatchObject({ ok: true, narrowed: true, command: "bun test --timeout 5000 (2 of 3 test files, affected by 1 changed file)" });
    expect(part.outputTail).toContain("across 2 files");

    write(dir, { "src/lonely.ts": "export {};" });
    for (const changed of ["package.json", "src/lonely.ts"]) {
      const all = await runToolCapability(dir, "test_runner", { affected: { changedFiles: [changed] } });
      expect(all).toMatchObject({ ok: true, command: "bun test --timeout 5000" });
      expect(all.narrowed).toBeUndefined();
      expect(all.outputTail).toContain("across 3 files");
    }
  });

  test.each(["bun test tests/c.test.ts", "bun test --coverage", "bun test && true", "bun echo.ts"])("`%s` is run as it is", async (command) => {
    const dir = tempDir({ ...REPO, "echo.ts": ECHO, ".sdd/tools.yaml": toolsYaml({ command }) });
    const res = await runToolCapability(dir, "test_runner", { affected: { changedFiles: ["src/a.ts"] } });
    expect(res).toMatchObject({ ok: true, command });
    expect(res.narrowed).toBeUndefined();
  });

  test("maxConcurrency limits the workers of `bun test --parallel` and is told to every command", async () => {
    const files = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`tests/${n}.test.ts`, `import { test } from "bun:test";\nimport fs from "node:fs";\ntest("t", async () => { fs.appendFileSync("pids", process.pid + " " + process.env.SDD_TEST_CONCURRENCY + "\\n"); await Bun.sleep(100); });`]));
    const dir = tempDir({ ...files, "echo.ts": ECHO, ".sdd/tools.yaml": toolsYaml({ command: "bun test --parallel" }) });
    const res = await runToolCapability(dir, "test_runner", { maxConcurrency: 2 });
    expect(res).toMatchObject({ ok: true, command: "bun test --parallel=2 --max-concurrency=2" });
    const seen = fs.readFileSync(path.join(dir, "pids"), "utf8").trim().split("\n");
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBeLessThanOrEqual(2);
    expect(seen.every((line) => line.endsWith(" 2"))).toBe(true);

    for (const command of ["bun test --parallel=3 --max-concurrency=5", "bun echo.ts", "bun test"]) {
      write(dir, { ".sdd/tools.yaml": toolsYaml({ command }) });
      expect((await runToolCapability(dir, "test_runner", { maxConcurrency: 2 })).command).toBe(command);
    }
    write(dir, { ".sdd/tools.yaml": toolsYaml({ command: "bun echo.ts" }) });
    expect(echoed((await runToolCapability(dir, "test_runner", { maxConcurrency: 3, env: { PATH: process.env.PATH! } })).outputTail).limit).toBe("3");
  });

  test("the limit does not make the same failure look like another one", () => {
    const failed = (max: number) => computeDefectSignature([{ description: `gate failed (exit 1): bun test --parallel=${max} --max-concurrency=${max}`, evidence: "x" }]);
    expect(failed(1)).toBe(failed(4));
  });
});

describe("ResourceGovernor", () => {
  test.each<[string, Partial<HostCapacitySnapshot>, number]>([
    ["a healthy computer", {}, 4],
    ["memory pressure warn", { memoryPressure: "warn" }, 1],
    ["memory pressure critical", { memoryPressure: "critical" }, 1],
    ["unknown memory pressure", { memoryPressure: "unknown" }, 1],
    ["a load of 85%", { loadAvg1m: 8.5 }, 1],
    ["two and a half free cores", { loadAvg1m: 7.5 }, 2],
    ["memory for three", { availableMemoryBytes: 3.9 * GIB }, 3],
    ["memory for none", { availableMemoryBytes: 0.2 * GIB }, 1],
    ["disk space for two", { freeDiskBytes: 14 * GIB }, 2],
    ["unknown memory and disk space", { availableMemoryBytes: null, freeDiskBytes: null }, 4],
  ])("recommendedConcurrency with %s", (_name, over, expected) => {
    expect(governorOn(over).recommendedConcurrency("/", 4)).toBe(expected);
  });

  test("recommendedConcurrency never throws, and asks nothing when one is wanted", () => {
    const failing = governorOn({}, { probeHost: () => { throw new Error("no sysctl"); } });
    expect([4, 1, 0].map((max) => failing.recommendedConcurrency("/", max))).toEqual([1, 1, 1]);
  });

  test("the computer can be looked at, and a slot taken, whatever the PATH is", async () => {
    const { PATH } = process.env;
    try {
      process.env.PATH = "/nowhere";
      expect(probeHostCapacity("/").cpuCores).toBeGreaterThan(0);
      if (process.platform === "darwin") expect(probeHostCapacity("/").memoryPressure).not.toBe("unknown");
      expect(await governorOn().withHeavySlot({ targetDir: "/", owner: "test", maxWaitMs: 200 }, async () => "in")).toBe("in");
    } finally {
      process.env.PATH = PATH;
    }
  });

  test("withHeavySlot gives the slot back after a result and after an error", async () => {
    const governor = governorOn();
    const request = { targetDir: "/", owner: "test", maxWaitMs: 200 };
    expect(await governor.withHeavySlot(request, async (lease) => lease.slotName)).toBe("heavy-slot-0");
    await expect(governor.withHeavySlot(request, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await governor.withHeavySlot(request, async (lease) => lease.slotName)).toBe("heavy-slot-0");
  });

  test("withHeavySlot shares the slot of the run around it instead of waiting for it", async () => {
    const governor = governorOn();
    const request = { targetDir: "/", owner: "test", maxWaitMs: 200 };
    await governor.withHeavySlot(request, async (outer) => {
      process.env.SDD_HEAVY_LEASE_ID = outer.leaseId;
      expect(await governor.withHeavySlot(request, async (inner) => [inner.inherited, inner.leaseId])).toEqual([true, outer.leaseId]);
      delete process.env.SDD_HEAVY_LEASE_ID;
      await expect(governor.withHeavySlot(request, async () => "in")).rejects.toThrow("Timed out waiting"); // Still taken
    });
  });

  test("no service is started on a full disk", async () => {
    const dir = tempDir();
    const start = withServiceHarness({ spec: { start_argv: ["touch", "started"] }, cwd: dir, env: {}, logPath: path.join(dir, "log"), governor: governorOn({ freeDiskBytes: GIB }) }, async () => "ran");
    await expect(start).rejects.toThrow("Insufficient free disk space");
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe("Factory", () => {
  function project(tasks: Array<Record<string, unknown>>, files: Record<string, string>): string {
    const dir = tempDir();
    onboardProject(path.resolve(import.meta.dir, ".."), { target: dir, name: "smart-demo", packs: ["backend-api"], runtimes: ["claude-code"] });
    write(dir, files);
    const file = path.join(dir, ".sdd/context.yaml");
    const state = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { stage: unknown; tasks: unknown; gates: Record<string, { status: string }> };
    state.stage = { current: "implementation", status: "in_progress" };
    for (const gate of ["gate_1_discovery", "gate_2_requirements", "gate_3_spec", "gate_4_plan"]) state.gates[gate].status = "approved";
    state.tasks = tasks;
    fs.writeFileSync(file, Bun.YAML.stringify(state, null, 2));
    return dir;
  }
  const task = (id: string, status: string, file: string) => ({ id, title: id, slice_type: "vertical_slice", seam: id, status, blocked_by: [], output_paths: [file], spec_refs: [] });
  const commitAll = (dir: string): void => {
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: dir }).exitCode).toBe(0);
    }
  };

  test("after a repair the affected tests run first, and all of them before the reviewers", async () => {
    const value = (n: number) => `export const a = ${n};\n`;
    const check = (file: string, name: string) => `import { expect, test } from "bun:test";\nimport { ${name} } from "../src/${file}.ts";\ntest("src/${file}.ts", () => expect(${name}).toBe(3));\n`;
    const dir = project([task("T-01", "done", "src/a.ts")], {
      "src/a.ts": value(1),
      "src/c.ts": "export const c = 3;\n",
      "tests/a.test.ts": check("a", "a"),
      "tests/c.test.ts": check("c", "c"),
      ".sdd/tools.yaml": toolsYaml({ command: "bun test" }),
    });
    commitAll(dir);
    let repairs = 0;
    const roles: string[] = [];
    const res = await runFactory({
      rootDir: dir,
      driverId: "mock",
      runTestGate: true,
      enforceStageGatekeepers: false,
      maxSteps: 12,
      governor: governorOn(),
      mockHandler: (brief) => {
        roles.push(brief.role);
        if (brief.role === "implementer") fs.writeFileSync(path.join(brief.cwd, "src/a.ts"), value(++repairs + 1));
        return { ok: true, summary: "PASS", durationMs: 1 };
      },
    });
    const gates = res.timeline.filter((t) => t.action.startsWith("TEST_RUNNER_GATE")).map((t) => `${t.verdict} ${/bun test[^':]*/.exec(t.summary)?.[0]}`);
    expect(gates).toEqual(["FAIL bun test", "FAIL bun test (1 of 2 test files, affected by 1 changed file)", "PASS bun test"]);
    expect(roles.slice(0, 3)).toEqual(["implementer", "implementer", expect.stringContaining("reviewer")]);
  });

  test("the review of a wave starts with the tests that the wave affects", async () => {
    const dir = project([task("T-01", "ready", "src/a.ts"), task("T-02", "ready", "src/later.ts")], { ...REPO, ".sdd/tools.yaml": toolsYaml({ command: "bun test" }) });
    commitAll(dir);
    const res = await runFactory({
      rootDir: dir,
      driverId: "mock",
      runTestGate: true,
      reviewEveryPhase: true,
      enforceStageGatekeepers: false,
      maxSteps: 1,
      mockHandler: (brief) => {
        if (brief.role === "implementer") write(brief.cwd, { [brief.outputPaths![0]]: "export const a = 2;\n" });
        return { ok: true, summary: "PASS", durationMs: 1, issues: [] };
      },
    });
    expect(res.timeline.find((t) => /^WAVE_\d+_TEST_GATE$/.test(t.action))).toMatchObject({ verdict: "PASS", summary: expect.stringContaining("bun test (2 of 3 test files, affected by 2 changed files)") });
  });

  test("a busy computer gets one task at a time, and an agent that writes takes a slot", async () => {
    const dir = project([task("T-01", "ready", "src/one.ts"), task("T-02", "ready", "src/two.ts")], {});
    commitAll(dir);
    const run = async (governor: ResourceGovernor) => {
      const events: string[] = [];
      const leases: Array<string | undefined> = [];
      await runFactory({
        rootDir: dir,
        driverId: "mock",
        enforceStageGatekeepers: false,
        maxSteps: 1,
        governor,
        onEvent: (event) => events.push(event),
        mockHandler: (brief) => {
          leases.push(brief.extraEnv?.SDD_HEAVY_LEASE_ID);
          return { ok: false, summary: "stop here", durationMs: 1 };
        },
      });
      return { leases, events: events.filter((event) => event.startsWith("[RESOURCES]")) };
    };
    const busy = await run(governorOn({ loadAvg1m: 9 }));
    expect(busy.leases).toEqual([expect.stringMatching(/^lease-/)]);
    expect(busy.events).toEqual([expect.stringContaining("1 task(s) at a time instead of 2")]);

    const free = await run(governorOn());
    expect(new Set(free.leases).size).toBe(2);
    expect(free.events).toEqual([]);
  });
});
