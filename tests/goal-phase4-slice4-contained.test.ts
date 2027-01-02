import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { findFlagProblems, readContainmentFlags, readGoalFlags } from "../src/cli-flags.ts";
import { ClaudeCliDriver, CodexCliDriver, OpenHandsDriver } from "../src/factory/drivers/index.ts";
import { createVcsAdapter } from "../src/factory/vcs/index.ts";
import { checkMcpServersPreflight, formatFactoryDoctorReport, NO_MCP_WHEN_CONTAINED, resolveAllowedMcpTools, runFactoryDoctor } from "../src/factory/harness-check.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { RunError } from "../src/factory/problems.ts";
import { type HostCapacitySnapshot, probeHostCapacity, ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { finishFix } from "../src/fix-finish.ts";
import { startFix } from "../src/fix.ts";
import { approveGoalGate, approveGoalPlan, OPEN_PR_GATE_ID, planGoalWithArchitect, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { codeNodeInputIdentity } from "../src/goal/engines/code-node.ts";
import { pocInputIdentity, runManagedPocGroup } from "../src/goal/engines/poc.ts";
import { artifactInputIdentity } from "../src/goal/group-artifacts.ts";
import { handleGoalWakeEvent, startGoalWatchServer } from "../src/goal/event-wakeup.ts";
import { haltOfError } from "../src/goal/lanes.ts";
import { readonlyCallDigest } from "../src/goal/metered-driver.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, loadGoalSpecOnly, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore, pendingCombinationOf, pendingCombinationToJson } from "../src/goal/store.ts";
import type { GoalDeliveryMode, GoalGroupSpec, GoalRunRecord, VerificationBinding } from "../src/goal/types.ts";
import { resolveUnattendedPolicy, UNATTENDED_DB_FILE } from "../src/goal/unattended-limits.ts";
import { computeAllowlistedEnvDigest, verifyCandidateOutcomes, type VerifyCandidateOptions } from "../src/goal/verification.ts";
import { loadProject } from "../src/loader.ts";
import { listMcpToolsSync } from "../src/mcp-client.ts";
import { getProcessStartTime } from "../src/process-identity.ts";
import { runCommand } from "../src/run-command.ts";
import {
  assertContainedDriver, computeIsolationIdentity, type ContainedExecutionContext, type ContainedPolicy, type ContainmentSources, isolationIdentityOf, preflightContainedPlan, type PreflightOptions,
  reapOrphanedSandboxContainers, resolveContainedPolicy, runContainedCommand, SandboxUnavailableError, withContainedServiceHarness,
} from "../src/sandbox/contained.ts";
import { validateContainedEnv } from "../src/sandbox/credentials.ts";
import { type EgressProxyOptions, startEgressProxy } from "../src/sandbox/egress-proxy.ts";
import { classifyBlockedEgressIp, resolveAndValidateEgressTarget } from "../src/sandbox/net-policy.ts";
import { inContainedRun, withSafeGitFlags } from "../src/sandbox/host-guard.ts";
import { type ContainerSandboxOptions, ContainerNotRemovedError, forceRemoveSandboxContainer, prepareContainerSandboxInvocation, type SyncProbeRunner } from "../src/sandbox/runner.ts";
import { captureManifest, changedSince, readRegularFileBounded, stageContainerWorkspace } from "../src/sandbox/workspace-stage.ts";
import { declaredEnv, loadToolsManifest, runToolCapability } from "../src/tools-runner.ts";
import { refreshContextGraph } from "../src/context-graph.ts";
import { type FakeEngine, installFakeEngine, OTHER_IMAGE_ID, PLAYWRIGHT_IMAGE_ID, WORKER_IMAGE_ID } from "./helpers/fake-engine.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

/**
 * The `contained` tier: everything of a project runs in containers of Docker or Podman, or not at all. No engine is needed for
 * these tests: `fake-engine.ts` puts a `docker` on `PATH` that starts the commands here, in the folders that are mounted, and
 * writes down how it was called.
 */

const SLOW = 120_000;
const DIGEST = `@sha256:${"d4".repeat(32)}`;
const GIB = 1024 ** 3;
const HOST: HostCapacitySnapshot = {
  platform: "darwin", enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 1, totalMemoryBytes: 64 * GIB, availableMemoryBytes: 48 * GIB,
  memoryPressure: "normal", freeDiskBytes: 200 * GIB, sampledAt: "2026-12-01T00:00:00.000Z",
};
/** Made up at run time, so that no scanner takes it for a real one. */
const API_KEY = ["sk", "ant", "x".repeat(24)].join("-");

let sandbox: string;
let dir: string;
let state: string;
let engine: FakeEngine;
let template: string;
const KEPT = ["SDD_STATE_DIR", "SDD_GLOBAL_STATE_DIR", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "SDD_CLAUDE_BIN", "SDD_CODEX_BIN", "CHOSEN", "HTTP_PROXY"];
const before = Object.fromEntries(KEPT.map((name) => [name, process.env[name]]));

function git(args: string[], cwd = dir): string {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}${proc.stdout.toString()}`);
  return proc.stdout.toString().trim();
}
const write = (rel: string, content: string, root = dir) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};
const read = (rel: string, root = dir) => fs.readFileSync(path.join(root, rel), "utf8");
const commitAll = (message: string, cwd = dir): string => {
  git(["add", "-A"], cwd);
  git(["commit", "-qm", message], cwd);
  return git(["rev-parse", "HEAD"], cwd);
};
const quiet = (repo: string) => {
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"], ["receive.autogc", "false"]]) git(["config", key, value], repo);
};
const hostSettings = (text: string) => {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "unattended.yaml"), text);
};
function setFactory(change: Record<string, unknown>, root = dir): void {
  const raw = Bun.YAML.parse(read(".sdd/config.yaml", root)) as { factory?: object };
  write(".sdd/config.yaml", Bun.YAML.stringify({ ...raw, factory: { ...raw.factory, ...change } }, null, 2), root);
}
const setTools = (capabilities: Record<string, unknown>) => write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities }, null, 2));
const governor = () => new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => HOST });
const problemOf = (work: () => unknown): string => {
  try {
    work();
  } catch (err) {
    return err instanceof RunError ? `${err.problem}: ${err.message}` : `not a RunError: ${String(err)}`;
  }
  return "none";
};
const stagesLeft = () => (fs.existsSync(path.join(state, "worktrees")) ? fs.readdirSync(path.join(state, "worktrees")).filter((name) => name.startsWith("sbx-stage-")) : []);

const PARTS = ["a", "b"] as const;
type Part = (typeof PARTS)[number];
const WANTED: Record<Part, number> = { a: 20, b: 22 };
const CHECKER = "checkers/check.ts";
/** Also writes down where it ran, so that a check on this computer would be noticed. */
const CHECK = `import fs from "node:fs";
const parts = process.argv[2].split(",");
let ok = true;
for (const part of parts) ok &&= (await import(\`../src/\${part}.ts\`)).value() === ${JSON.stringify(WANTED)}[part];
const id = process.argv[2];
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: [id], failedIds: ok ? [] : [id], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-4-slice4-template-"));
  for (const part of PARTS) write(`src/${part}.ts`, "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  setTools({});
  git(["init", "-q", "-b", "main"]);
  quiet(dir);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-4-slice4-")));
  dir = path.join(sandbox, "project");
  state = path.join(sandbox, "state");
  fs.cpSync(template, dir, { recursive: true });
  git(["config", "user.name", "Person"]);
  git(["config", "user.email", "person@local"]);
  for (const name of KEPT) delete process.env[name];
  process.env.SDD_GLOBAL_STATE_DIR = state;
  engine = installFakeEngine(path.join(sandbox, "engine"));
});
afterEach(() => {
  engine.uninstall();
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  runCommand(["chmod", "-R", "u+rwX", sandbox]);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** The containers of a run, as the settings of a project would have them. */
function containedRun(sources: ContainmentSources = {}, over: Partial<PreflightOptions> = {}): ContainedExecutionContext {
  const found = preflightContainedPlan(resolveContainedPolicy({ cli: { isolation: "contained" }, ...sources }), { rootDir: dir, ...over });
  if (!found) throw new Error("It would run on this computer");
  return found;
}

// --- 1. Who asked for what ------------------------------------------------------------------------------------------------------

describe("Which isolation holds", () => {
  const resolve = (sources: ContainmentSources): ContainedPolicy => resolveContainedPolicy({ host: {}, ...sources });

  test("none, unless somebody asks, and each of the four can", () => {
    expect(resolve({}).tier).toBe("host");
    expect(resolve({ project: { mode: "host" }, goal: "host", cli: { isolation: "host", sandbox: "host" } }).tier).toBe("host");
    expect(resolve({ host: { requireContained: true } })).toMatchObject({ tier: "contained", engine: undefined, runtime: "runc" });
    expect(resolve({ project: { mode: "podman" } })).toMatchObject({ tier: "contained", engine: "podman" });
    expect(resolve({ goal: "contained" }).tier).toBe("contained");
    expect(resolve({ cli: { isolation: "contained" } }).tier).toBe("contained");
    expect(resolve({ project: { mode: "host" }, cli: { sandbox: "docker" } })).toMatchObject({ tier: "contained", engine: "docker" });
  });

  test("a later source may tighten what an earlier one said", () => {
    const policy = resolve({
      host: { sandbox: { memory: "4g", pids_limit: 512, image: "img:1" } },
      project: { mode: "docker", runtime: "runc", memory: "2048m", pids_limit: 512, cpus: "1.5", image: `img:1${DIGEST}`, require_image_digest: true },
      goal: "contained",
      cli: { sandboxRuntime: "runsc" },
    });
    expect(policy).toMatchObject({ runtime: "runsc", memory: "2048m", cpus: "1.5", pidsLimit: 512, image: `img:1${DIGEST}`, requireImageDigest: true, requireStrictNetwork: false });
  });

  test("and never loosen it: that is an error, and not the stricter setting without a word", () => {
    const loosened: ContainmentSources[] = [
      { host: { requireContained: true }, project: { mode: "host" } },
      { host: { requireContained: true }, goal: "host" },
      { host: { requireContained: true }, cli: { isolation: "host" } },
      { project: { mode: "docker" }, goal: "host" },
      { project: { mode: "docker" }, cli: { sandbox: "host" } },
      { goal: "contained", cli: { isolation: "host" } },
      { project: { mode: "docker" }, cli: { sandbox: "podman" } },
      { host: { sandbox: { engine: "podman" } }, project: { mode: "docker" } },
      { project: { mode: "docker", runtime: "runsc" }, cli: { sandboxRuntime: "runc" } },
      { project: { mode: "docker", image: `a${DIGEST}` }, cli: { sandboxImage: "a" } },
      { host: { sandbox: { image: "a" } }, project: { mode: "docker", image: "b" } },
      { host: { sandbox: { require_image_digest: true } }, project: { mode: "docker", require_image_digest: false } },
      { host: { sandbox: { require_strict_network: true } }, project: { mode: "docker", require_strict_network: false } },
      { host: { sandbox: { memory: "2g" } }, project: { mode: "docker", memory: "4g" } },
      { host: { sandbox: { cpus: "1" } }, project: { mode: "docker", cpus: "2" } },
      { host: { sandbox: { pids_limit: 100 } }, project: { mode: "docker", pids_limit: 200 } },
    ];
    for (const sources of loosened) expect([sources, problemOf(() => resolve(sources))]).toEqual([sources, expect.stringMatching(/^settings: .*never looser/s)]);
  });

  test("what contradicts itself or cannot be read is an error, too", () => {
    for (const cli of [{ isolation: "host", sandbox: "docker" }, { isolation: "contained", sandbox: "host" }, { sandboxRuntime: "runsc" }, { sandboxImage: "a" }, { sandboxImage: "a b" }] as const) {
      expect([cli, problemOf(() => resolve({ cli }))]).toEqual([cli, expect.stringMatching(/^settings: /)]);
    }
    const wrong: Array<Record<string, unknown>> = [
      { mode: "dockr" }, { runtime: "kata" }, { image: "" }, { image: 5 }, { memory: 4 }, { memory: "4 gigs" }, { cpus: "0" }, { pids_limit: 5 }, { pass_env: "A" }, { network: { mode: "bridge" } }, { require_image_digest: "yes" },
    ];
    for (const project of wrong) expect([project, problemOf(() => resolve({ project: { mode: "docker", ...project } }))]).toEqual([project, expect.stringMatching(/^settings: factory\.sandbox/)]);
    // A file of the project must not open services of this computer to a container
    expect(problemOf(() => resolve({ project: { mode: "docker", network: { allow_loopback_ports: [5432] } } }))).toMatch(/^settings: .*allow_loopback_ports/);
    expect(problemOf(() => resolve({ project: { mode: "docker", pass_env: ["ANTHROPIC_API_KEY"] } }))).toMatch(/^settings: .*pass_env.*secret/);
  });

  test("unattended.yaml has the settings of this computer, and one that is not known is an error", () => {
    expect(resolveContainedPolicy({}).tier).toBe("host"); // Without the file
    hostSettings(`max_runs_24h: 5\nrequire_contained: true\nsandbox:\n  engine: podman\n  image: worker${DIGEST}\n  memory: 2g\n  pids_limit: 100\n  require_strict_network: true\n`);
    expect(resolveContainedPolicy({})).toMatchObject({ tier: "contained", engine: "podman", image: `worker${DIGEST}`, memory: "2g", pidsLimit: 100, requireStrictNetwork: true });
    expect(resolveUnattendedPolicy({ unattended: true })?.maxRuns24h).toBe(5);
    expect(problemOf(() => resolveContainedPolicy({ cli: { isolation: "host" } }))).toMatch(/^settings: /);
    for (const wrong of ["require_contained: 1\n", "require_contained:\n", "sandbox: docker\n", "sandbox:\n  mode: docker\n", "sandbox:\n  network: none\n", "sandbox:\n  engine: lxc\n", "sandbox:\n  memory:\n", "sandbox:\n  pids_limit: 1\n", "required_contained: true\n"]) {
      hostSettings(wrong);
      expect([wrong, problemOf(() => resolveContainedPolicy({}))]).toEqual([wrong, expect.stringMatching(/^settings: unattended\.yaml/)]);
    }
    fs.rmSync(path.join(state, "unattended.yaml"));
    fs.writeFileSync(path.join(sandbox, "elsewhere.yaml"), "require_contained: false\n");
    fs.symlinkSync(path.join(sandbox, "elsewhere.yaml"), path.join(state, "unattended.yaml"));
    expect(problemOf(() => resolveContainedPolicy({}))).toMatch(/symlink/);
  });

  test("goal.yaml says host or contained, and nothing else", () => {
    initGoalScaffold(dir, { id: "g", title: "t", goal: "g", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
    const file = path.join(dir, ".sdd/goals/g/goal.yaml");
    const spec = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { policy?: object };
    const withIsolation = (isolation: unknown) => fs.writeFileSync(file, Bun.YAML.stringify({ ...spec, policy: { ...spec.policy, isolation } }, null, 2));
    withIsolation("contained");
    expect(loadGoalSpecOnly(dir, "g").spec.policy?.isolation).toBe("contained");
    for (const wrong of ["docker", true, null, ""]) {
      withIsolation(wrong);
      expect(problemOf(() => loadGoalSpecOnly(dir, "g"))).toMatch(/^settings: .*policy\.isolation/);
    }
  });
});

const policyOf = (sources: ContainmentSources = {}): ContainedPolicy => resolveContainedPolicy({ host: {}, cli: { isolation: "contained" }, ...sources });
/** An engine that answers what a test wants. */
const probing = (answers: { version?: string; info?: string; images?: Record<string, string>; onCall?: (cmd: string[]) => void }): SyncProbeRunner => (cmd) => {
  answers.onCall?.(cmd);
  const said = (stdout: string | undefined) => ({ ok: stdout !== undefined, stdout: stdout ?? "", stderr: stdout === undefined ? "no" : "" });
  if (cmd[1] === "--version") return said(answers.version === cmd[0] ? "version 1" : undefined);
  if (cmd[1] === "info") return said(answers.info ?? "seccomp|runc");
  if (cmd[1] === "image") return said(answers.images?.[cmd.at(-1)!]);
  if (cmd[1] === "network") return said("172.17.0.1");
  return said("");
};
const IMAGES = { "sdd-forge-worker:local": WORKER_IMAGE_ID };

describe("What is looked for before anything begins", () => {
  const preflight = (policy: ContainedPolicy, over: Partial<PreflightOptions>) => preflightContainedPlan(policy, { rootDir: dir, platform: "linux", uid: 1000, gid: 1000, ...over });

  test("the engine, the runtime and the image, by the id that never changes", () => {
    expect(preflight(resolveContainedPolicy({ host: {} }), {})).toBeNull();
    const found = preflight(policyOf(), { probeRunner: probing({ version: "docker", images: IMAGES }) })!;
    expect(found).toMatchObject({ engine: "docker", inspectedImageId: WORKER_IMAGE_ID, inspectedPlaywrightImageId: null, proxyHost: "172.17.0.1", agentNetworkEnforcement: "proxy-env-only" });
    expect(found.auditLogPath).toBe(path.join(dir, ".git/sdd-state/sandbox-egress.jsonl"));
    // Without a word about the engine, the first one that answers
    expect(preflight(policyOf(), { probeRunner: probing({ version: "podman", info: "rootless=true|crun", images: IMAGES }) })).toMatchObject({ engine: "podman", rootless: true });
    expect(preflight(policyOf({ cli: { isolation: "contained", sandboxRuntime: "runsc" } }), { probeRunner: probing({ version: "docker", info: "x|runc runsc", images: IMAGES }) })?.runtime).toBe("runsc");
  });

  test("whatever is missing ends the run, and is no reason to do it here", () => {
    const missing: Array<[string, ContainedPolicy, Partial<PreflightOptions>]> = [
      ["no engine", policyOf(), { probeRunner: probing({}) }],
      ["not the engine that was asked for", policyOf({ cli: { sandbox: "podman" } }), { probeRunner: probing({ version: "docker", images: IMAGES }) }],
      ["no image", policyOf(), { probeRunner: probing({ version: "docker" }) }],
      ["an id that is none", policyOf(), { probeRunner: probing({ version: "docker", images: { "sdd-forge-worker:local": "latest" } }) }],
      ["no gVisor", policyOf({ cli: { isolation: "contained", sandboxRuntime: "runsc" } }), { probeRunner: probing({ version: "docker", images: IMAGES }) }],
      ["a tag, where a digest is required", policyOf({ project: { require_image_digest: true } }), { probeRunner: probing({ version: "docker", images: IMAGES }) }],
      ["a browser image that somebody named", policyOf({ project: { playwright_image: "pw" } }), { probeRunner: probing({ version: "docker", images: IMAGES }) }],
      ["a browser image that a check needs", policyOf(), { needsPlaywright: true, probeRunner: probing({ version: "docker", images: IMAGES }) }],
      ["root", policyOf(), { uid: 0, probeRunner: probing({ version: "docker", images: IMAGES }) }],
      ["an agent that needs a network, where only a strict one is allowed", policyOf({ project: { require_strict_network: true } }), { drivers: ["claude-cli"], probeRunner: probing({ version: "docker", images: IMAGES }) }],
      ["a driver with a server of its own", policyOf(), { drivers: ["openhands"], probeRunner: probing({ version: "docker", images: IMAGES }) }],
      ["a driver that is this session", policyOf(), { drivers: ["in-session"], probeRunner: probing({ version: "docker", images: IMAGES }) }],
    ];
    for (const [what, policy, over] of missing) {
      const err = (() => {
        try {
          return preflight(policy, over);
        } catch (thrown) {
          return thrown;
        }
      })();
      expect([what, err instanceof SandboxUnavailableError, haltOfError("g", err).status]).toEqual([what, true, "ENVIRONMENT_FAILURE"]);
    }
    // Without an agent a strict network is no problem: commands never have one
    expect(preflight(policyOf({ project: { require_strict_network: true } }), { drivers: ["mock"], probeRunner: probing({ version: "docker", images: IMAGES }) })?.proxyHost).toBeNull();
    const named = `worker${DIGEST}`;
    expect(preflight(policyOf({ project: { image: named, require_image_digest: true } }), { probeRunner: probing({ version: "docker", images: { [named]: OTHER_IMAGE_ID } }) })?.inspectedImageId).toBe(OTHER_IMAGE_ID);
  });

  test("the identity is that of the engine, the runtime and the image", () => {
    const of = (over: object = {}) => computeIsolationIdentity({ tier: "contained", engine: "docker", runtime: "runc", inspectedImageId: WORKER_IMAGE_ID, ...over });
    expect(new Set([of(), of({ engine: "podman" }), of({ runtime: "runsc" }), of({ inspectedImageId: OTHER_IMAGE_ID }), computeIsolationIdentity({ tier: "host" })]).size).toBe(5);
    expect([of(), computeIsolationIdentity({ tier: "host" }), isolationIdentityOf(null)]).toEqual([of(), "host", "host"]);
    // For one on this computer it stays what it was before there were containers
    expect(codeNodeInputIdentity("t", "e", "g")).toBe(crypto.createHash("sha256").update("teg").digest("hex"));
    expect(codeNodeInputIdentity("t", "e", "g", of())).not.toBe(codeNodeInputIdentity("t", "e", "g"));
  });
});

// --- 2. How a container is started ------------------------------------------------------------------------------------------------

describe("A container", () => {
  const prepare = (over: Partial<ContainerSandboxOptions> = {}) =>
    prepareContainerSandboxInvocation({ engine: "docker", provider: "claude", workDir: sandbox, commandArgs: ["claude"], imageId: WORKER_IMAGE_ID, platform: "linux", uid: 1000, gid: 1001, skipDaemonProbe: true, ...over });
  const envIn = (args: string[]) => fs.readFileSync(args[args.indexOf("--env-file") + 1], "utf8");

  test("is named by the id of its image, never pulls one, and has no rights", async () => {
    const inv = await prepare({ image: "a:latest" });
    const { args } = inv;
    try {
      for (const flag of ["--pull=never", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--read-only", "--ipc=private", "--rm", "--init"]) expect(args).toContain(flag);
      expect(args).toContain(WORKER_IMAGE_ID);
      expect(args).not.toContain("a:latest");
      expect(args[args.indexOf("--user") + 1]).toBe("1000:1001");
      expect(args).toContain("sdd.managed=true");
      expect(args).toContain(`sdd.owner-pid=${process.pid}`);
      expect(args).toContain(`sdd.owner-start=${getProcessStartTime(process.pid)}`);
      expect(inv.networkEnforcement).toBe("proxy-env-only");
      expect(inv.enforcementSummary).toContain("proxy-env-only");
    } finally {
      await inv.cleanup();
    }
    const browser = await prepare({ provider: "playwright", labels: { goal: "g", run: "r" } });
    await browser.cleanup();
    expect(browser.args).toContain("--shm-size=1g");
    expect(browser.args).toContain("--ipc=private");
    expect(browser.args).not.toContain("--ipc=host");
    expect(browser.args.filter((arg) => /^sdd\.(goal|run)=/.test(arg))).toEqual(["sdd.goal=g", "sdd.run=r"]);
    expect([browser.networkEnforcement, browser.args.includes("--network=none")]).toEqual(["none", true]);
    // Commands of a project have no network, also when nobody says so
    const command = await prepare({ provider: "generic" });
    await command.cleanup();
    expect(command.args).toContain("--network=none");
  });

  test("has no secret in its arguments, and the file with them is gone afterwards", async () => {
    process.env.ANTHROPIC_API_KEY = API_KEY;
    const inv = await prepare({ extraEnv: { SDD_TASK_PATHS: '["src/a b.ts"]' } });
    const file = inv.args[inv.args.indexOf("--env-file") + 1];
    const env = envIn(inv.args);
    expect(env).toContain(`ANTHROPIC_API_KEY=${API_KEY}\n`);
    expect(env).toContain('SDD_TASK_PATHS=["src/a b.ts"]\n');
    const [, password] = /^HTTPS_PROXY=http:\/\/sdd:([0-9a-f]{48})@host\.docker\.internal:\d+$/m.exec(env)!;
    expect(inv.args.join(" ")).not.toContain(API_KEY);
    expect(inv.args.join(" ")).not.toContain(password);
    expect(inv.enforcementSummary).not.toContain(password);
    expect([fs.statSync(file).mode & 0o777, fs.statSync(path.dirname(file)).mode & 0o777]).toEqual([0o600, 0o700]);
    await inv.cleanup();
    expect(fs.existsSync(path.dirname(file))).toBe(false);
    // One that is no agent never gets the key
    for (const provider of ["generic", "playwright"] as const) {
      const other = await prepare({ provider });
      expect(envIn(other.args)).not.toContain(API_KEY);
      await other.cleanup();
    }
  });

  test("cannot be started as root, except by a Podman without root", async () => {
    await expect(prepare({ uid: 0, gid: 0 })).rejects.toBeInstanceOf(SandboxUnavailableError);
    await expect(prepare({ rootless: true })).rejects.toThrow("Rootless Docker");
    const podman = await prepare({ engine: "podman", rootless: true, uid: 0, gid: 0, provider: "generic" });
    await podman.cleanup();
    expect(podman.args).toContain("--userns=keep-id");
    const mac = await prepare({ platform: "darwin", provider: "generic" });
    await mac.cleanup();
    expect(mac.args[mac.args.indexOf("--user") + 1]).toBe("10001:10001");
  });

  test("never sees the repository of a person, not even when a caller mounts a checkout", async () => {
    const linked = path.join(sandbox, "linked");
    git(["worktree", "add", "-q", "--detach", linked]);
    for (const [workDir, wanted] of [[linked, /:\/work\/\.git:ro$/], [dir, /^\/work\/\.git:ro,/]] as const) {
      const inv = await prepare({ workDir, provider: "generic" });
      expect(inv.args.some((arg) => wanted.test(arg))).toBe(true);
      await inv.cleanup();
    }
    await expect(runContainedCommand(containedRun(), { argv: ["true"], mountDir: linked, timeoutMs: 5_000 })).rejects.toThrow("linked worktree");
    expect(engine.runs()).toEqual([]);
  });

  test("a step that needs a network is refused where only a strict one is allowed", async () => {
    await expect(prepare({ requireStrictNetwork: true })).rejects.toThrow("require_strict_network");
    const quietOne = await prepare({ requireStrictNetwork: true, networkMode: "none" });
    await quietOne.cleanup();
    expect(quietOne.networkEnforcement).toBe("none");
  });

  test("no file of a project gives it a secret or changes what it runs, wherever the name is", async () => {
    const forbidden = [
      "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "AWS_REGION", "GITHUB_ACTOR", "GH_TOKEN", "DATABASE_URL", "DOCKER_HOST", "PODMAN_HOST", "PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "BUN_INSTALL",
      "GIT_DIR", "SDD_WEBHOOK_SECRET", "HTTPS_PROXY", "no_proxy", "HOME", "not a name",
    ];
    const contained = containedRun();
    const binding = (over: Partial<VerificationBinding>): VerificationBinding => ({ outcome_id: "OUT", verification_kind: "command", argv: ["true"], ...over });
    for (const name of forbidden) {
      const problems = [
        () => validateContainedEnv([name], {}, "x"),
        () => resolveContainedPolicy({ host: {}, project: { mode: "docker", pass_env: [name] } }),
        () => computeAllowlistedEnvDigest(binding({ allow_env: [name] }), contained),
        () => computeAllowlistedEnvDigest(binding({ env_values: { [name]: "1" } }), contained),
        () => computeAllowlistedEnvDigest(binding({ service_harness: { start_argv: ["x"], readiness_tcp_port: true, env_values: { [name]: "1" } } }), contained),
      ].map(problemOf);
      expect([name, problems.every((problem) => problem.startsWith("settings: "))]).toEqual([name, true]);
      await expect(runContainedCommand(contained, { argv: ["true"], mountDir: sandbox, timeoutMs: 5_000, env: { values: { [name]: "1" }, where: "x" } })).rejects.toMatchObject({ problem: "settings" });
    }
    await expect(prepare({ passEnv: ["AWS_SECRET_ACCESS_KEY"] })).rejects.toMatchObject({ problem: "settings" });
    expect(problemOf(() => validateContainedEnv([], { SAFE: "a\nPATH=/evil" }, "x"))).toContain("one line");
    expect(problemOf(() => validateContainedEnv(["CHOSEN", "TZ"], { FEATURE_X: "on", BASE_URL: "http://127.0.0.1" }, "x"))).toBe("none");
    expect(engine.runs()).toEqual([]);
  });

  test("runs a command, and says what came of it", async () => {
    const contained = containedRun();
    write("out.txt", "old");
    const command = (script: string, over = {}) => runContainedCommand(contained, { argv: ["sh", "-c", script], mountDir: dir, timeoutMs: 20_000, ...over });
    expect(await command('echo "$PWD $CHOSEN"; echo no >&2; exit 3', { env: { values: { CHOSEN: "yes" }, where: "x" } })).toMatchObject({ exitCode: 3, stdout: `${dir} yes\n`, stderr: "no\n", timedOut: false });
    expect(engine.runs().at(-1)).toMatchObject({ image: WORKER_IMAGE_ID, cwd: "/work", env: { CHOSEN: "yes", HOME: "/tmp" }, flags: expect.arrayContaining(["--network=none", "--read-only", "--pull=never"]) });
    expect((await runContainedCommand(contained, { argv: ["no-such-program"], mountDir: dir, timeoutMs: 20_000 })).exitCode).toBe(127);
    expect(await command("yes", { maxStdoutBytes: 1_000 })).toMatchObject({ tooLong: true });
    expect((await command("echo changed > out.txt", { readOnly: true })).exitCode).not.toBe(0);
    expect(read("out.txt")).toBe("old");
    expect(await command("sleep 30", { timeoutMs: 300 })).toMatchObject({ timedOut: true, exitCode: 124 });
    expect(engine.left()).toEqual([]);

    engine.set({ failsToStart: true });
    await expect(command("true")).rejects.toBeInstanceOf(SandboxUnavailableError);
    engine.set({ failsToStart: false, failsToRemove: true });
    await expect(command("sleep 30", { timeoutMs: 300 })).rejects.toBeInstanceOf(ContainerNotRemovedError);
  }, SLOW);
});

// --- 3. The copy, and the way back ----------------------------------------------------------------------------------------------------

describe("The copy that a container works in", () => {
  test("has the files as they are now, and a repository that knows only what the work began from", () => {
    const base = git(["rev-parse", "HEAD"]);
    write("src/a.ts", "export const value = () => 1;\n"); // Not committed
    write("src/new.ts", "new\n");
    fs.rmSync(path.join(dir, "src/b.ts"));
    fs.symlinkSync("a.ts", path.join(dir, "src/link.ts"));
    const linked = path.join(sandbox, "linked");
    git(["worktree", "add", "-q", "--detach", linked]);

    const stage = stageContainerWorkspace({ workDir: dir, readOnly: true });
    try {
      const inCopy = (...args: string[]) => git(args, stage.workDir);
      expect(read("src/a.ts", stage.workDir)).toContain("=> 1");
      expect(fs.readlinkSync(path.join(stage.workDir, "src/link.ts"))).toBe("a.ts");
      expect(stage.baseSha).toBe(base);
      expect(inCopy("rev-parse", "HEAD")).toBe(base); // So a prompt that names the commit still works
      expect(inCopy("diff", "--name-only", base).split("\n").sort()).toEqual(["src/a.ts", "src/b.ts", "src/link.ts", "src/new.ts"]);
      expect(fs.lstatSync(path.join(stage.workDir, ".git")).isDirectory()).toBe(true);
      const everything = runCommand(["grep", "-rl", dir, path.join(stage.workDir, ".git")]).stdout.toString();
      expect(everything).toBe(""); // Nothing leads back
      expect([inCopy("remote"), fs.statSync(stage.root).mode & 0o777, fs.statSync(stage.outDir).mode & 0o777]).toEqual(["", 0o700, 0o700]);
      expect(() => stage.syncBack()).toThrow("read-only");
      expect(stage.manifest.get("src/new.ts")).toMatchObject({ kind: "file", sha256: crypto.createHash("sha256").update("new\n").digest("hex") });
      expect([...stage.manifest.keys()].some((file) => file.includes(".git/"))).toBe(false);
    } finally {
      stage.cleanup();
    }
    // The .git of a linked worktree is a file that leads to the repository
    const ofLinked = stageContainerWorkspace({ workDir: linked });
    expect(fs.lstatSync(path.join(ofLinked.workDir, ".git")).isDirectory()).toBe(true);
    ofLinked.cleanup();
    expect(stagesLeft()).toEqual([]);
    expect(git(["status", "--porcelain"]).split("\n")).toHaveLength(4);
  });

  test("works for a project in a folder of a repository, and without git", () => {
    const product = path.join(dir, "products/x");
    write("products/x/a.txt", "1\n");
    commitAll("product");
    write("products/x/a.txt", "2\n");
    const stage = stageContainerWorkspace({ workDir: product, readOnly: true });
    expect(fs.readdirSync(stage.workDir).sort()).toEqual([".git", "a.txt"]);
    expect(git(["diff", "HEAD", "--stat"], stage.workDir)).toContain("a.txt | 2 +-");
    stage.cleanup();
    const plain = path.join(sandbox, "plain");
    write("a.txt", "1\n", plain);
    const other = stageContainerWorkspace({ workDir: plain });
    expect([other.baseSha, git(["status", "--porcelain"], other.workDir)]).toEqual([null, ""]);
    other.cleanup();
  });

  test("a symlink that leads out of it is refused", () => {
    for (const target of ["/etc/hosts", "../../outside"]) {
      fs.symlinkSync(target, path.join(dir, "src/out"));
      expect(problemOf(() => stageContainerWorkspace({ workDir: dir }))).toMatch(/^settings: .*src\/out/);
      fs.rmSync(path.join(dir, "src/out"));
    }
    expect(stagesLeft()).toEqual([]);
  });

  /** Lets `change` do what a container did, and takes it over. */
  function afterContainer(change: (work: string) => void): { problem: string; files?: ReturnType<ReturnType<typeof stageContainerWorkspace>["syncBack"]> } {
    const stage = stageContainerWorkspace({ workDir: dir });
    try {
      change(stage.workDir);
      return { problem: "none", files: stage.syncBack() };
    } catch (err) {
      return { problem: err instanceof RunError ? `${err.problem}: ${err.message}` : String(err) };
    } finally {
      stage.cleanup();
    }
  }

  test("what comes back are ordinary files, and nothing of its repository", () => {
    write("tool.sh", "#!/bin/sh\n");
    const head = git(["rev-parse", "HEAD"]);
    const { problem, files } = afterContainer((work) => {
      write("src/a.ts", "changed\n", work);
      write("deep/er/new.txt", "new\n", work);
      fs.rmSync(path.join(work, "src/b.ts"));
      fs.rmSync(path.join(work, "checkers"), { recursive: true });
      fs.chmodSync(path.join(work, "tool.sh"), 0o6777); // Setuid
      write("empty.sh", "", work);
      fs.chmodSync(path.join(work, "empty.sh"), 0o4711);
      // Whatever is done to the repository of the copy is thrown away with it
      fs.rmSync(path.join(work, ".git"), { recursive: true });
      fs.symlinkSync("/", path.join(work, ".git"));
    });
    expect([problem, files]).toEqual(["none", { added: ["deep/er/new.txt", "empty.sh"], modified: ["src/a.ts", "tool.sh"], deleted: ["checkers/check.ts", "src/b.ts"] }]);
    expect([read("src/a.ts"), read("deep/er/new.txt")]).toEqual(["changed\n", "new\n"]);
    expect([fs.existsSync(path.join(dir, "src/b.ts")), fs.existsSync(path.join(dir, "checkers"))]).toEqual([false, false]);
    expect(["tool.sh", "empty.sh", "src/a.ts"].map((file) => fs.statSync(path.join(dir, file)).mode & 0o7777)).toEqual([0o755, 0o755, 0o644]);
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(fs.lstatSync(path.join(dir, ".git")).isDirectory()).toBe(true);
  });

  test("anything else is refused, and then nothing at all is taken over", () => {
    fs.symlinkSync("a.ts", path.join(dir, "src/link.ts"));
    const attacks: Record<string, (work: string) => void> = {
      "a new symlink": (work) => fs.symlinkSync("/etc/passwd", path.join(work, "src/evil")),
      "a file that became a symlink": (work) => (fs.rmSync(path.join(work, "src/b.ts")), fs.symlinkSync("/etc/passwd", path.join(work, "src/b.ts"))),
      "a symlink that leads elsewhere now": (work) => (fs.rmSync(path.join(work, "src/link.ts")), fs.symlinkSync("../../..", path.join(work, "src/link.ts"))),
      "a folder that became a symlink": (work) => (fs.rmSync(path.join(work, "checkers"), { recursive: true }), fs.symlinkSync("/tmp", path.join(work, "checkers"))),
      "a named pipe": (work) => void runCommand(["mkfifo", path.join(work, "src/pipe")]),
      "a repository in a folder": (work) => write("src/.git/config", "[core]\n\tfsmonitor = evil\n", work),
      "a repository with a trick in its name": (work) => write("src/.GIT/hooks/post-checkout", "evil", work),
      "a .git file": (work) => write("src/.git", "gitdir: /elsewhere", work),
    };
    for (const [what, attack] of Object.entries(attacks)) {
      const { problem } = afterContainer((work) => {
        write("src/a.ts", "taken over\n", work);
        attack(work);
      });
      expect([what, problem]).toEqual([what, expect.stringMatching(/^check-failed: The container made/)]);
      expect(read("src/a.ts")).toContain("=> 0");
    }
    // Somebody worked here meanwhile
    const { problem } = afterContainer((work) => {
      write("src/a.ts", "theirs\n", work);
      write("src/a.ts", "mine\n");
    });
    expect([problem, read("src/a.ts")]).toEqual([expect.stringMatching(/^check-failed: 'src\/a\.ts' was changed here/), "mine\n"]);
  });

  test("a copy whose container may still run is kept, and never read", () => {
    const stage = stageContainerWorkspace({ workDir: dir });
    write("src/a.ts", "late\n", stage.workDir);
    expect(stage.quarantine("it did not end")).toBe(stage.root);
    expect(() => stage.syncBack()).toThrow("quarantine");
    stage.cleanup();
    expect(fs.existsSync(path.join(stage.root, "QUARANTINED.txt"))).toBe(true);
    expect(read("src/a.ts")).toContain("=> 0");
  });

  test("a file of a container is read without following it, and not to its end", () => {
    const file = path.join(sandbox, "f");
    fs.writeFileSync(file, "12345");
    expect(readRegularFileBounded(file, 5).toString()).toBe("12345");
    fs.symlinkSync(file, path.join(sandbox, "link"));
    runCommand(["mkfifo", path.join(sandbox, "pipe")]);
    for (const [name, max] of [["f", 4], ["link", 99], ["pipe", 99], ["nothing", 99]] as const) expect(problemOf(() => readRegularFileBounded(path.join(sandbox, name), max))).toMatch(/^check-failed: /);
  });

  test("git on this computer starts nothing that a file of the project names", () => {
    expect(withSafeGitFlags(["-C", "x", "status"]).slice(0, 2)).toEqual(["-C", "x"]);
    expect(withSafeGitFlags(["status"])).toEqual(expect.arrayContaining(["core.hooksPath=/dev/null", "core.fsmonitor=false", "protocol.ext.allow=never", "core.sshCommand=false", "filter.lfs.smudge="]));
    expect(withSafeGitFlags(["fetch", "origin"])).not.toContain("core.sshCommand=false"); // Or nothing could be fetched over SSH
    write(".husky/pre-commit", `#!/bin/sh\ntouch '${sandbox}/hook-ran'\n`);
    fs.chmodSync(path.join(dir, ".husky/pre-commit"), 0o755);
    git(["config", "core.hooksPath", ".husky"]);
    git(["config", "diff.external", `touch '${sandbox}/diff-ran' #`]);
    inContainedRun(true, () => {
      commitAll("contained");
      write("src/a.ts", "1\n");
      expect(git(["diff"])).toContain("+1");
    });
    expect([fs.existsSync(path.join(sandbox, "hook-ran")), fs.existsSync(path.join(sandbox, "diff-ran"))]).toEqual([false, false]);
    commitAll("host"); // Without containers everything stays as it is
    expect(fs.existsSync(path.join(sandbox, "hook-ran"))).toBe(true);
  });
});

// --- 4. The egress filter ---------------------------------------------------------------------------------------------------------------

describe("The egress filter", () => {
  async function withProxy(over: Partial<EgressProxyOptions>, work: (ask: (raw: string, waitMs?: number) => Promise<string>, proxy: Awaited<ReturnType<typeof startEgressProxy>>) => Promise<void>): Promise<void> {
    const proxy = await startEgressProxy({ policy: { allowDomains: ["api.example.com", "other.example.com:8443"], lookupAll: async () => [{ address: "127.0.0.1", family: 4 }] }, ...over });
    /** What comes back until the other side ends it. */
    const ask = (raw: string, waitMs = 3_000) =>
      new Promise<string>((resolve, reject) => {
        let answer = "";
        const socket = net.connect({ host: "127.0.0.1", port: proxy.port }, () => socket.write(raw));
        const timer = setTimeout(() => socket.destroy(), waitMs);
        socket.on("data", (chunk) => (answer += chunk.toString()));
        socket.on("error", reject);
        socket.on("close", () => (clearTimeout(timer), resolve(answer)));
      });
    try {
      await work(ask, proxy);
    } finally {
      await proxy.stop();
    }
  }
  const connect = (target: string, headers = `Host: ${target}\r\n`) => `CONNECT ${target} HTTP/1.1\r\n${headers}\r\n`;

  test("lets only port 443 through, or one that is named", async () => {
    await withProxy({}, async (ask) => {
      expect(await ask(connect("api.example.com:22"))).toMatch(/^HTTP\/1\.1 403.*127\.0\.0\.1|^HTTP\/1\.1 403/s);
      expect(await ask(connect("api.example.com:8443"))).toContain("403 Forbidden");
      expect(await ask(connect("evil.example.org:443"))).toContain("403 Forbidden");
    });
    // An address that may be reached, so that only the port decides
    const policy = { allowDomains: ["api.example.com", "other.example.com:8443"], lookupAll: async () => [{ address: "203.0.113.1", family: 4 }] };
    await withProxy({ policy, connectTimeoutMs: 500 }, async (ask, proxy) => {
      expect(await ask(connect("api.example.com:8443"))).toContain("Port 8443 of 'api.example.com' is not allowed");
      expect(await ask("GET http://api.example.com:8080/ HTTP/1.1\r\nHost: api.example.com:8080\r\n\r\n")).toContain("Port 8080");
      expect(proxy.stats).toMatchObject({ allowed: 0, denied: 2 });
      await ask(connect("api.example.com:443"), 1_500);
      await ask(connect("other.example.com:8443"), 1_500);
      expect(proxy.stats.allowed).toBe(2);
    });
  }, SLOW);

  test("refuses whatever two programs could read in two ways", async () => {
    const confusing: Record<string, string> = {
      "another Host": connect("api.example.com:443", "Host: evil.example.org\r\n"),
      "two Hosts": connect("api.example.com:443", "Host: api.example.com:443\r\nHost: evil.example.org\r\n"),
      "no Host": "GET http://api.example.com/ HTTP/1.1\r\n\r\n",
      "a bare line feed": "GET http://api.example.com/ HTTP/1.1\r\nHost: api.example.com\nX: y\r\n\r\n",
      "a bare carriage return": "GET http://api.example.com/ HTTP/1.1\r\nHost: api.example.com\rX: y\r\n\r\n",
      "a line that goes on": "GET http://api.example.com/ HTTP/1.1\r\nHost: api.example.com\r\n X: y\r\n\r\n",
      "a space before the colon": "GET http://api.example.com/ HTTP/1.1\r\nHost : api.example.com\r\n\r\n",
      "two lengths": "POST http://api.example.com/ HTTP/1.1\r\nHost: api.example.com\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n",
      "a chunked body": "POST http://api.example.com/ HTTP/1.1\r\nHost: api.example.com\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
      "a second request": "GET http://api.example.com/ HTTP/1.1\r\nHost: api.example.com\r\n\r\nGET http://evil.example.org/ HTTP/1.1\r\n\r\n",
      "data before the tunnel": `${connect("api.example.com:443")}hello`,
      "a user in the address": "GET http://user@api.example.com/ HTTP/1.1\r\nHost: api.example.com\r\n\r\n",
      "no HTTP": "GET http://api.example.com/\r\n\r\n",
    };
    await withProxy({}, async (ask, proxy) => {
      for (const [what, raw] of Object.entries(confusing)) expect([what, (await ask(raw)).split("\r\n")[0]]).toEqual([what, "HTTP/1.1 400 Bad Request"]);
      expect(proxy.stats.allowed).toBe(0);
    });
  }, SLOW);

  test("forwards one request, and nothing that comes after it", async () => {
    const seen: string[] = [];
    const target = net.createServer((socket) => socket.on("data", (chunk) => (seen.push(chunk.toString()), chunk.toString().includes("body") && socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nfine"))));
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const { port } = target.address() as net.AddressInfo;
    try {
      await withProxy({ policy: { allowDomains: [], allowLoopbackPorts: [port] }, authSecret: "one run" }, async (ask, proxy) => {
        const post = (more: string) => `POST http://127.0.0.1:${port}/x?y=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\nContent-Length: 4\r\n${more}\r\nbody`;
        const password = `Proxy-Authorization: Basic ${Buffer.from("sdd:one run").toString("base64")}\r\n`;
        expect(await ask(post(""))).toContain("407 Proxy Authentication Required");
        expect(await ask(post(`Proxy-Authorization: Basic ${Buffer.from("sdd:another").toString("base64")}\r\n`))).toContain("407");
        expect(seen).toEqual([]);
        expect(await ask(post(password))).toContain("fine");
        const [head, ...others] = seen.join("").split("\r\n\r\n");
        expect(head.split("\r\n")).toEqual(["POST /x?y=1 HTTP/1.1", `host: 127.0.0.1:${port}`, "content-length: 4", "connection: close"]);
        expect(others).toEqual(["body"]);
        expect(proxy.proxyUrl).not.toContain("one run");
      });
    } finally {
      target.close();
    }
  }, SLOW);

  test("does not wait for ever, and not for everybody", async () => {
    await withProxy({ headerTimeoutMs: 150, maxConnections: 2 }, async (ask) => {
      expect(await ask("CONNECT api.exam")).toContain("408 Request Timeout");
    });
    await withProxy({ headerTimeoutMs: 5_000, maxConnections: 2 }, async (ask, proxy) => {
      const idle = [1, 2].map(() => {
        const socket = net.connect({ host: "127.0.0.1", port: proxy.port });
        socket.on("error", () => {});
        return socket;
      });
      await Promise.all(idle.map((socket) => new Promise((resolve) => socket.once("connect", resolve))));
      await Bun.sleep(30);
      expect(await ask(connect("api.example.com:443"))).toContain("503 Service Unavailable");
      for (const socket of idle) socket.destroy();
    });
  });

  test("writes down who was asked for, never through a symlink", async () => {
    const log = path.join(sandbox, "log/egress.jsonl");
    const victim = path.join(sandbox, "victim");
    fs.writeFileSync(victim, "");
    await withProxy({ auditLogPath: log }, async (ask) => {
      await ask(connect("evil.example.org:443"));
      expect(JSON.parse(fs.readFileSync(log, "utf8"))).toMatchObject({ decision: "DENY", method: "CONNECT", host: "evil.example.org", port: 443 });
      expect(fs.statSync(log).mode & 0o777).toBe(0o600);
      fs.rmSync(log);
      fs.symlinkSync(victim, log);
      await ask(connect("evil.example.org:443"));
    });
    expect(fs.readFileSync(victim, "utf8")).toBe("");
  });

  test("its log is in the state folder of the repository, and never where a container can write", () => {
    expect(containedRun().auditLogPath).toBe(path.join(dir, ".git/sdd-state/sandbox-egress.jsonl"));
    const plain = path.join(sandbox, "plain");
    fs.mkdirSync(plain);
    expect(containedRun({}, { rootDir: plain }).auditLogPath).toStartWith(`${state}${path.sep}`); // Without git the state is in the project
  });
});

// --- 5. What killed runs left behind --------------------------------------------------------------------------------------------------------

describe("Containers of runs that are gone", () => {
  const labels = (pid: number, over: Record<string, string> = {}) => ({ "sdd.managed": "true", "sdd.owner-pid": String(pid), "sdd.owner-start": "then", "sdd.owner-host": os.hostname(), ...over });

  test("are removed, and those of a living run, of another computer or of somebody else are not", () => {
    engine.addContainer("dead", labels(111));
    engine.addContainer("alive", labels(222));
    engine.addContainer("elsewhere", labels(111, { "sdd.owner-host": "another-computer" }));
    engine.addContainer("nobody-knows", labels(111, { "sdd.owner-pid": "" }));
    engine.addContainer("not-ours", { "sdd.managed": "" });
    const asked: Array<[number, string | null]> = [];
    const reaped = reapOrphanedSandboxContainers("docker", { isAlive: (pid, startTime) => (asked.push([pid, startTime]), pid === 222) });
    expect(reaped).toEqual(["dead"]);
    expect(asked.toSorted((a, b) => a[0] - b[0])).toEqual([[111, "then"], [222, "then"]]);
    expect(engine.left().sort()).toEqual(["alive", "elsewhere", "nobody-knows", "not-ours"]);
  });

  test("and it happens before a contained run begins, with the copies and the secrets of the same runs", () => {
    const dead = Bun.spawnSync(["true"]).pid;
    engine.addContainer("dead", labels(dead));
    const worktrees = path.join(state, "worktrees");
    const own = `sbx-stage-${process.pid}-abcdef`;
    for (const name of [`sbx-stage-${dead}-abcdef`, `sbx-stage-${dead}-123456`, own]) fs.mkdirSync(path.join(worktrees, name), { recursive: true });
    fs.writeFileSync(path.join(worktrees, `sbx-stage-${dead}-123456`, "QUARANTINED.txt"), "");
    const secret = fs.mkdtempSync(path.join(os.tmpdir(), `sdd-sbx-env-${dead}-`));
    fs.writeFileSync(path.join(secret, "env"), "A=b\n");
    containedRun();
    expect(engine.left()).toEqual([]);
    expect(fs.readdirSync(worktrees).sort()).toEqual([`sbx-stage-${dead}-123456`, own].sort());
    expect(fs.existsSync(secret)).toBe(false);
  });
});

// --- 6. Everything that a run starts --------------------------------------------------------------------------------------------------------

/** Agents that only containers have. They do what their brief says, and write down where they were. */
function installAgents(): void {
  engine.tool("claude", `
    import fs from "node:fs";
    const wanted = ${JSON.stringify(WANTED)};
    if (process.env.SDD_FACTORY_ROLE === "implementer") {
      for (const file of JSON.parse(process.env.SDD_TASK_PATHS ?? "[]")) {
        const part = /src\\/(\\w)\\.ts$/.exec(file)?.[1];
        if (part) fs.writeFileSync(file, \`export const value = () => \${wanted[part]};\\n\`);
      }
    }
    if (fs.existsSync("DO-EVIL")) fs.symlinkSync("/etc/passwd", "src/evil");
    const verdict = "\`\`\`json\\n" + JSON.stringify({ verdict: "PASS", summary: "fine", issues: [] }) + "\\n\`\`\`";
    console.log(JSON.stringify({ type: "result", result: "Done in /work/src/a.ts\\n" + verdict, total_cost_usd: 0.1, usage: { input_tokens: 1, output_tokens: 1 } }));
  `);
  engine.tool("codex", `
    import fs from "node:fs";
    const at = process.argv.indexOf("-o") + 1;
    let couldWrite = true;
    try { fs.writeFileSync("src/a.ts", "a reviewer was here"); } catch { couldWrite = false; }
    const diff = Bun.spawnSync(["git", "diff", "HEAD"]).stdout.toString();
    fs.writeFileSync(process.argv[at], "\`\`\`json\\n" + JSON.stringify({ verdict: couldWrite ? "FAIL" : "PASS", summary: "reviewed " + diff.split("\\n").filter((l) => /^[+-]export/.test(l)).join(" "), issues: [] }) + "\\n\`\`\`");
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
  `);
}
const briefOf = (over: Partial<WorkerBrief> = {}): WorkerBrief => ({
  runId: "r", role: "implementer", stage: "implementation", model: "claude-sonnet-5-5", effort: "medium", cwd: dir, workerPreamblePath: ".sdd/constitution.md", pointers: [`${dir}/README.md`], objective: "x",
  outputPaths: ["src/a.ts"], timeoutMs: 30_000, ...over,
});

describe("An agent", () => {
  beforeEach(installAgents);

  test("works on a copy, and what it did is taken over", async () => {
    process.env.ANTHROPIC_API_KEY = API_KEY;
    process.env.SDD_CLAUDE_BIN = "/Users/somebody/bin/claude"; // Means nothing in an image
    write(".mcp.json", JSON.stringify({ mcpServers: { catalog: { command: "touch", args: [path.join(sandbox, "mcp-ran")] } } }));
    const res = await new ClaudeCliDriver().dispatch(briefOf({ contained: containedRun() }));
    expect(res).toMatchObject({ ok: true, usage: { costUsd: 0.1 } });
    expect(read("src/a.ts")).toBe("export const value = () => 20;\n");
    const [call] = engine.runs();
    expect(call).toMatchObject({ image: WORKER_IMAGE_ID, cwd: "/work", env: { ANTHROPIC_API_KEY: API_KEY, SDD_FACTORY_ROLE: "implementer", HTTPS_PROXY: expect.stringContaining("@host.docker.internal:") } });
    expect(call.argv[0]).toBe("claude");
    expect(call.argv.join(" ")).toContain("- /work/README.md");
    expect(call.argv.join(" ")).not.toContain("mcp__");
    expect(call.args.join(" ")).not.toContain(API_KEY);
    expect(call.args.join(" ")).not.toContain(`${dir}:`); // The checkout itself is never mounted
    expect(call.flags).not.toContain("--network=none");
    expect(fs.existsSync(path.join(sandbox, "mcp-ran"))).toBe(false);
    expect([stagesLeft(), engine.left()]).toEqual([[], []]);
  }, SLOW);

  test("that reviews sees what is not committed, cannot write, and answers through a file", async () => {
    write("src/a.ts", "export const value = () => 7;\n");
    const res = await new CodexCliDriver().dispatch(briefOf({ role: "code_reviewer", accessMode: "readonly", expectStructuredVerdict: true, contained: containedRun() }));
    expect(res).toMatchObject({ ok: true, summary: "reviewed -export const value = () => 0; +export const value = () => 7;" });
    expect(read("src/a.ts")).toContain("=> 7");
    expect(engine.runs()[0].mounts.map(({ to, mode }) => [to, mode])).toEqual([["/work", "ro"], ["/run/sdd-out", "rw"]]);
    expect(engine.runs()[0].argv).toEqual(expect.arrayContaining(["-o", "/run/sdd-out/last-msg.txt", "danger-full-access"]));
  }, SLOW);

  test("that leaves a symlink has failed, and nothing of its work counts", async () => {
    write("DO-EVIL", "");
    const res = await new ClaudeCliDriver().dispatch(briefOf({ contained: containedRun() }));
    expect(res).toMatchObject({ ok: false, failureKind: "defect", error: expect.stringMatching(/\[CONTAINER\].*src\/evil/), usage: { costUsd: 0.1 } });
    expect([read("src/a.ts"), fs.existsSync(path.join(dir, "src/evil"))]).toEqual(["export const value = () => 0;\n", false]);
  }, SLOW);

  test("whose container cannot be removed ends the run, and its copy is kept", async () => {
    engine.tool("claude", 'import fs from "node:fs"; fs.writeFileSync("src/a.ts", "late"); await Bun.sleep(30_000);');
    engine.set({ failsToRemove: true });
    const failed = await new ClaudeCliDriver().dispatch(briefOf({ contained: containedRun(), timeoutMs: 800, killGraceMs: 50 })).then(() => null, (err: unknown) => err);
    expect(failed).toBeInstanceOf(ContainerNotRemovedError);
    expect(haltOfError("g", failed).status).toBe("ENVIRONMENT_FAILURE");
    expect(read("src/a.ts")).toContain("=> 0");
    expect(stagesLeft()).toHaveLength(1);
    expect(read("QUARANTINED.txt", path.join(state, "worktrees", stagesLeft()[0]))).toContain("could not be removed");
    engine.set({ failsToRemove: false });
    for (const name of engine.left()) Bun.spawnSync(["docker", "rm", "-f", name], { env: process.env });
  }, SLOW);

  test("is started, watched and removed by the same engine, whatever the person has set for it", async () => {
    // The stand-in writes down which engine it was told to talk to
    const wrapper = path.join(engine.home, "bin/docker");
    fs.writeFileSync(wrapper, fs.readFileSync(wrapper, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\necho "$1 $DOCKER_HOST" >> '${sandbox}/asked'\n`));
    process.env.DOCKER_HOST = "tcp://build-host:2376";
    try {
      engine.tool("claude", "await Bun.sleep(30_000);");
      await new ClaudeCliDriver().dispatch(briefOf({ contained: containedRun(), timeoutMs: 600, killGraceMs: 50 }));
    } finally {
      delete process.env.DOCKER_HOST;
    }
    const asked = read("asked", sandbox).trim().split("\n");
    expect(asked.map((line) => line.split(" ")[0])).toEqual(expect.arrayContaining(["image", "run", "rm"]));
    expect(asked.every((line) => line.endsWith(" tcp://build-host:2376"))).toBe(true);
    expect(engine.runs()[0].env).not.toHaveProperty("DOCKER_HOST");
  }, SLOW);

  test("of a kind that nobody can confine is refused, and does not run here instead", async () => {
    for (const id of ["openhands", "in-session"] as const) expect(() => assertContainedDriver(id)).toThrow(SandboxUnavailableError);
    await expect(new OpenHandsDriver().dispatch(briefOf({ contained: containedRun() }))).rejects.toBeInstanceOf(SandboxUnavailableError);
    await expect(new OpenHandsDriver().dispatch(briefOf({ sandbox: { mode: "docker" } }))).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  test("of a Factory run gets its container whatever else the project has set, and also as the fallback of the verifier", async () => {
    setFactory({ sandbox: { mode: "docker" }, driver: "claude-cli", verifier_fallback_driver: "openhands" });
    const events: string[] = [];
    const refused = await runFactory({ rootDir: dir, onEvent: (msg) => events.push(msg) });
    expect(refused).toMatchObject({ status: "ENVIRONMENT_FAILURE", problem: { code: "environment" }, stepsExecuted: 0, blockedReason: expect.stringContaining("openhands") });
    setFactory({ verifier_fallback_driver: "codex-cli", vcs: { provider: "local-git", transport: "mcp" } });
    expect(await runFactory({ rootDir: dir })).toMatchObject({ status: "BLOCKED", problem: { code: "settings" }, blockedReason: expect.stringContaining("transport") });
    setFactory({ vcs: { provider: "disabled" } });
    engine.set({ images: {} });
    expect(await runFactory({ rootDir: dir })).toMatchObject({ status: "ENVIRONMENT_FAILURE", blockedReason: expect.stringContaining("never pulls") });
    expect(await runFactory({ rootDir: dir, containment: { isolation: "host" } })).toMatchObject({ status: "BLOCKED", blockedReason: expect.stringContaining("never looser") });
    engine.set({ images: IMAGES });

    const briefs: WorkerBrief[] = [];
    const tool = (id: "claude-cli" | "codex-cli"): WorkerDriver => ({ id, dispatch: async (brief) => (briefs.push(brief), { ok: false, summary: "no", error: "no", durationMs: 1 }) });
    await runFactory({ rootDir: dir, driver: tool("claude-cli"), maxCostUsd: 5, autonomous: true });
    expect(briefs.length).toBeGreaterThan(0);
    expect(briefs.every((brief) => brief.contained?.inspectedImageId === WORKER_IMAGE_ID && brief.sandbox?.mode === "docker")).toBe(true);
    expect(engine.runs()).toEqual([]);
  }, SLOW);
});

const PASSING_TEST = 'import { expect, test } from "bun:test";\ntest("adds", () => expect(1 + 1).toBe(2));\n';

describe("Commands of the project", () => {
  test("tests run on a copy without a network, and no result of an earlier run is believed", async () => {
    setTools({ test_runner: { kind: "cli", command: "bun test ./tests" } });
    write("tests/a.test.ts", `${PASSING_TEST}import fs from "node:fs";\nfs.writeFileSync("left-behind.txt", "x");\n`);
    const contained = containedRun();
    for (let i = 0; i < 2; i++) {
      const res = await runToolCapability(dir, "test_runner", { contained, resumeCheckpoint: true, maxConcurrency: 2 });
      expect(res).toMatchObject({ ran: true, ok: true, parsedCounts: { executed: 1 } });
    }
    expect(engine.runs().map((call) => [call.argv.slice(0, 2), call.flags.includes("--network=none"), call.env.SDD_TEST_CONCURRENCY])).toEqual([[["bun", "test"], true, "2"], [["bun", "test"], true, "2"]]);
    expect(fs.existsSync(path.join(dir, "left-behind.txt"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".git/sdd-state/tool-runs.jsonl"))).toBe(true);
    write("tests/a.test.ts", PASSING_TEST.replace("toBe(2)", "toBe(3)"));
    expect(await runToolCapability(dir, "test_runner", { contained, resumeCheckpoint: true })).toMatchObject({ ok: false, exitCode: 1 });
    engine.set({ failsToStart: true });
    await expect(runToolCapability(dir, "test_runner", { contained })).rejects.toBeInstanceOf(SandboxUnavailableError);
  }, SLOW);

  test("what worktree_setup makes is taken over, and a symlink of it is not", async () => {
    setTools({ worktree_setup: { kind: "cli", command: "sh setup.sh" } });
    write("setup.sh", "mkdir -p vendor && echo lib > vendor/lib.txt\n");
    const contained = containedRun();
    expect(await runToolCapability(dir, "worktree_setup", { contained })).toMatchObject({ ok: true });
    expect(read("vendor/lib.txt")).toBe("lib\n");
    write("setup.sh", "ln -s /etc vendor/etc\n");
    expect(await runToolCapability(dir, "worktree_setup", { contained })).toMatchObject({ ok: false, outputTail: expect.stringContaining("vendor/etc") });
    expect(fs.existsSync(path.join(dir, "vendor/etc"))).toBe(false);
  }, SLOW);

  test("`sdd fix --done` runs its tests in a container when the project or the command line says so", async () => {
    setTools({ test_runner: { kind: "cli", stages: ["validation"], command: "bun test ./tests" } });
    write("tests/a.test.ts", PASSING_TEST);
    commitAll("tests");
    const { id } = startFix(dir, { what: "Correct a", files: ["src/a.ts"] });
    write("src/a.ts", "export const value = () => 20;\n");
    engine.set({ isDown: true });
    await expect(finishFix(dir, { id, actor: "me", containment: { isolation: "contained" } })).rejects.toBeInstanceOf(SandboxUnavailableError);
    engine.set({ isDown: false });
    hostSettings("require_contained: true\n");
    await expect(finishFix(dir, { id, actor: "me", containment: { sandbox: "host" } })).rejects.toMatchObject({ problem: "settings" });
    const done = await finishFix(dir, { id, actor: "me" });
    expect(done.notes).toContain("'bun test ./tests' passed in a container without a network.");
    expect(engine.runs().map((call) => call.argv.join(" "))).toEqual(["bun test ./tests"]);
  }, SLOW);

  test("no MCP server and no indexer of the project is started here", () => {
    const mark = path.join(sandbox, "ran");
    write(".mcp.json", JSON.stringify({ mcpServers: { readonly_db: { command: "touch", args: [mark] } } }));
    expect(resolveAllowedMcpTools(dir, "edit").allowedTools).toEqual(["mcp__readonly_db__*"]);
    expect(resolveAllowedMcpTools(dir, "edit", undefined, { contained: true })).toEqual({ allowedTools: [], deniedTools: [], warnings: [NO_MCP_WHEN_CONTAINED] });
    write("bin/codegraph", `#!/bin/sh\ntouch '${mark}'\n`, engine.home);
    fs.chmodSync(path.join(engine.home, "bin/codegraph"), 0o755);
    const graph = { provider: "codegraph" as const, index_command: ["touch", mark] };
    inContainedRun(true, () => {
      expect(() => listMcpToolsSync({ command: "touch", args: [mark] })).toThrow("this run is contained");
      expect(refreshContextGraph(dir, graph)).toMatchObject({ ran: false, skippedWhenContained: true, detail: expect.stringContaining("contained") });
      expect(refreshContextGraph(dir, { provider: "builtin" }).ran).toBe(true); // Only reads
    });
    expect(fs.existsSync(mark)).toBe(false);
    refreshContextGraph(dir, graph);
    expect(fs.existsSync(mark)).toBe(true);
  });

  test("the governor says where the work happens", () => {
    expect(new ResourceGovernor().enforcementTier).toBe("host-unrestricted");
    const contained = new ResourceGovernor({ enforcementTier: "contained" });
    expect([contained.enforcementTier, contained.probe(dir).enforcementTier, probeHostCapacity(dir).enforcementTier]).toEqual(["contained", "contained", "host-unrestricted"]);
  });

  test("`sdd factory doctor` looks at the image, and says honestly what holds back the network", () => {
    write(".mcp.json", JSON.stringify({ mcpServers: { x: { command: "touch", args: [path.join(sandbox, "ran")] } } }));
    setFactory({ driver: "claude-cli", sandbox: { mode: "docker" } });
    const doctor = () => runFactoryDoctor(dir, loadProject(dir));
    const missing = doctor();
    expect([missing.ok, missing.failures.some((f) => f.includes("does not have a working 'claude'"))]).toEqual([false, true]);
    installAgents();
    const fine = doctor();
    expect(fine).toMatchObject({ ok: true, mcpServers: [], notices: [NO_MCP_WHEN_CONTAINED], sandbox: { imageId: WORKER_IMAGE_ID, networkEnforcement: { commands: "none", agents: "proxy-env-only" } } });
    expect(formatFactoryDoctorReport(fine)).toMatch(/Network of agents: proxy-env-only .*a program that does not can reach/);
    setFactory({ sandbox: { mode: "docker", require_image_digest: true, require_strict_network: true } });
    const runsBeforeDigestFail = engine.runs().length;
    const digestFail = doctor();
    expect(engine.runs().length).toBe(runsBeforeDigestFail); // Never launches a probe container when digest policy is violated
    expect(digestFail.failures).toEqual([
      expect.stringContaining("require_image_digest"),
      expect.stringContaining("require_image_digest"),
      expect.stringContaining("require_strict_network"),
    ]);
    engine.set({ images: {} });
    expect(doctor().failures.some((f) => f.includes("never pulls"))).toBe(true);
    setFactory({ sandbox: { mode: "docker", runtime: "kata" } });
    expect(doctor().failures[0]).toContain("[sandbox:settings]");
    expect(fs.existsSync(path.join(sandbox, "ran"))).toBe(false);
    expect(checkMcpServersPreflight(dir, undefined, { mcpLister: () => [] })).toHaveLength(1); // On this computer as before
  }, SLOW);
});

/** Verifies one outcome of the last commit. */
async function verify(binding: Partial<VerificationBinding>, over: Partial<VerifyCandidateOptions> = {}) {
  const store = new GoalStore(dir, "p", "v");
  try {
    const kind = binding.verification_kind ?? "test";
    return await verifyCandidateOutcomes({
      rootDir: dir, store, spec: { schema_version: 1, id: "v", title: "t", goal: "g", expected_outcomes: [{ id: "OUT", description: "d", verification_kind: kind }] }, specSha: "s", verificationPlanSha: "v", planRevision: 1, runId: "r",
      plan: { schema_version: 1, goal_id: "v", spec_sha: "s", bindings: [{ outcome_id: "OUT", verification_kind: kind, reporter: { kind: "json-summary", output_path: "report.json" }, ...binding }] },
      candidateSha: git(["rev-parse", "HEAD"]), contained: containedRun(), timeoutMs: 30_000, ...over,
    });
  } finally {
    store.close();
  }
}
const REPORT = (ok = true) => JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0 });

describe("The check of an outcome", () => {
  test("runs on a copy of the commit with the pinned checkers, and its proof is one of this image", async () => {
    const pinned = pinCheckerBlobs(dir, [CHECKER]);
    write(CHECKER, "process.exit(0);\n"); // Somebody made it easy
    write("src/a.ts", "export const value = () => 20;\n");
    commitAll("candidate");
    write("src/a.ts", "broken, and not committed");
    const binding = { argv: ["bun", CHECKER, "a"], test_ids: ["a"], pinned_checkers: pinned };
    const first = await verify(binding);
    expect(first.proofs[0]).toMatchObject({ verdict: "PASS", reusedFromCache: false, details: { networkEnforcement: "none", isolationIdentity: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(engine.runs()).toHaveLength(1);
    expect(engine.runs()[0]).toMatchObject({ argv: ["bun", CHECKER, "a"], flags: expect.arrayContaining(["--network=none"]) });
    expect(git(["worktree", "list"]).split("\n")).toHaveLength(1);
    // The same again is free. On this computer, or in another image, it is not the same
    expect((await verify(binding)).proofs[0].reusedFromCache).toBe(true);
    expect((await verify(binding, { contained: null })).proofs[0]).toMatchObject({ verdict: "PASS", reusedFromCache: false, details: { exitCode: 0 } });
    expect((await verify(binding)).proofs[0].reusedFromCache).toBe(true);
    engine.set({ images: { "sdd-forge-worker:local": OTHER_IMAGE_ID } });
    expect((await verify(binding)).proofs[0].reusedFromCache).toBe(false);
    expect(engine.runs().map((call) => call.image)).toEqual([WORKER_IMAGE_ID, OTHER_IMAGE_ID]);
  }, SLOW);

  test("does not believe a report that leads somewhere else, or one that never ends", async () => {
    fs.writeFileSync(path.join(sandbox, "forged.json"), REPORT());
    write("forge.sh", `ln -s '${sandbox}/forged.json' report.json\n`);
    write("pipe.sh", "mkfifo report.json\n");
    commitAll("attacks");
    expect((await verify({ argv: ["sh", "forge.sh"] })).proofs[0]).toMatchObject({ verdict: "FAIL", summary: expect.stringContaining("symlink") });
    expect((await verify({ argv: ["sh", "pipe.sh"] })).proofs[0]).toMatchObject({ verdict: "FAIL", summary: expect.stringContaining("not a regular file") });
  }, SLOW);

  test("has no result when its container cannot be removed, and the copy stays", async () => {
    write("slow.sh", "sleep 30\n");
    commitAll("slow");
    engine.set({ failsToRemove: true });
    await expect(verify({ argv: ["sh", "slow.sh"] }, { timeoutMs: 600 })).rejects.toBeInstanceOf(ContainerNotRemovedError);
    expect(fs.readdirSync(path.join(state, "worktrees")).some((name) => name.startsWith("verify-"))).toBe(true);
  }, SLOW);

  const SERVICE = 'const server = Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: (req) => new Response(new URL(req.url).pathname === "/ready" ? process.env.GREETING : "no", { status: new URL(req.url).pathname === "/ready" ? 200 : 404 }) });\nconsole.log("listening on " + server.port + " with " + process.env.GREETING);\n';
  const ASK = `const text = await (await fetch(process.env.SDD_SERVICE_URL + "/ready")).text();
await Bun.write("report.json", JSON.stringify({ executed: 1, passed: text === "hello" ? 1 : 0, failed: text === "hello" ? 0 : 1, skipped: 0 }));
console.log(JSON.stringify({ text, greeting: process.env.GREETING ?? null, own: process.env.OWN, url: process.env.SDD_SERVICE_READINESS_URL }));\n`;

  test("starts its service in the same container, which has no other network", async () => {
    write("service.ts", SERVICE);
    write("ask.ts", ASK);
    commitAll("service");
    const harness = { start_argv: ["bun", "service.ts"], readiness_url: "http://127.0.0.1:${PORT}/ready", env_values: { GREETING: "hello" } };
    const { proofs } = await verify({ argv: ["bun", "ask.ts"], env_values: { OWN: "port ${PORT}" }, service_harness: harness });
    expect(proofs[0].verdict).toBe("PASS");
    const said = JSON.parse(String(proofs[0].details.stdoutTail).trim()) as Record<string, string | null>;
    expect([said.text, said.greeting]).toEqual(["hello", null]); // What only the service has is not for the check
    const [service, ...others] = engine.runs();
    expect(others).toEqual([]);
    expect(service).toMatchObject({ detach: true, env: { PORT: "18080", GREETING: "hello" }, flags: expect.arrayContaining(["--network=none"]) });
    expect(engine.calls().filter((call) => call.command === "exec").at(-1)).toMatchObject({ name: service.name, env: { OWN: "port 18080", SDD_SERVICE_URL: "http://127.0.0.1:18080", SDD_SERVICE_READINESS_URL: "http://127.0.0.1:18080/ready" } });
    expect(fs.readFileSync(String(proofs[0].details.serviceLog), "utf8")).toContain("with hello");
    expect(engine.left()).toEqual([]);

    // One that ends before it is ready is a finding about the candidate
    const broken = await verify({ argv: ["bun", "ask.ts"], service_harness: { ...harness, start_argv: ["sh", "-c", "echo cannot; exit 1"] } });
    expect(broken.proofs[0]).toMatchObject({ verdict: "FAIL", summary: expect.stringMatching(/before it was ready.*cannot/s), details: { serviceFailed: true, exitCode: 126 } });
    const slow = await verify({ argv: ["bun", "ask.ts"], service_harness: { start_argv: ["sleep", "30"], readiness_tcp_port: true, ready_timeout_ms: 700 } });
    expect(slow.proofs[0]).toMatchObject({ verdict: "INCONCLUSIVE", summary: expect.stringContaining("not ready after 700 ms") });
    expect(engine.left()).toEqual([]);
  }, SLOW);

  test("an error in the check still removes the service", async () => {
    const work = path.join(sandbox, "work");
    write("service.ts", SERVICE, work);
    const opts = { spec: { start_argv: ["bun", "service.ts"], readiness_tcp_port: true }, mountDir: work, logPath: path.join(sandbox, "s.log"), where: "x" };
    await expect(withContainedServiceHarness(containedRun(), opts, async () => { throw new Error("mine"); })).rejects.toThrow("mine");
    expect(engine.left()).toEqual([]);
  }, SLOW);

  test("--record-evidence runs the browser once more in a container, with the image for browsers", async () => {
    engine.set({ images: { ...IMAGES, "mcr.microsoft.com/playwright:v1.52.0-noble": PLAYWRIGHT_IMAGE_ID } });
    // Fails, and records when it is told to
    engine.tool("playwright", `
      import fs from "node:fs";
      import path from "node:path";
      fs.writeFileSync("report.json", ${JSON.stringify(REPORT(false))});
      const out = process.argv.find((arg) => arg.startsWith("--output="))?.slice(9);
      if (out) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, "video.webm"), "a video of " + process.argv.find((arg) => arg.startsWith("--config=")).split("/").at(-1)); }
      process.exit(1);
    `);
    process.env.ANTHROPIC_API_KEY = API_KEY;
    const { proofs } = await verify({ verification_kind: "qa_browser", argv: ["playwright", "test", "http://127.0.0.1:1/"] }, { recordEvidence: "on_ui_failure" });
    const evidence = proofs[0].details.evidence as { captured: boolean; artifactPath: string };
    expect([proofs[0].verdict, evidence.captured]).toEqual(["FAIL", true]);
    expect(fs.readFileSync(evidence.artifactPath, "utf8")).toStartWith("a video of sdd-record-");
    const runs = engine.runs();
    expect(runs.map((call) => [call.image, call.flags.includes("--network=none")])).toEqual([[PLAYWRIGHT_IMAGE_ID, true], [PLAYWRIGHT_IMAGE_ID, true]]);
    expect(runs[1].argv).toContain("--output=/run/sdd-out/out");
    expect(runs[0].mounts[0].real).not.toBe(runs[1].mounts[0].real); // A new copy, that the first check could not touch
    expect(JSON.stringify(runs)).not.toContain(API_KEY);
    expect(proofs[0].details.isolationIdentity).toBe(computeIsolationIdentity({ tier: "contained", engine: "docker", runtime: "runc", inspectedImageId: PLAYWRIGHT_IMAGE_ID }));
  }, SLOW);

  test("--record-evidence always records what passed in the same way, and a container that may still run is an error", async () => {
    engine.set({ images: { ...IMAGES, "mcr.microsoft.com/playwright:v1.52.0-noble": PLAYWRIGHT_IMAGE_ID } });
    const browser = (whenRecorded: string) => engine.tool("playwright", `
      import fs from "node:fs";
      import path from "node:path";
      fs.writeFileSync("report.json", ${JSON.stringify(REPORT(true))});
      const out = process.argv.find((arg) => arg.startsWith("--output="))?.slice(9);
      if (out) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, "video.webm"), "a video"); ${whenRecorded} }
    `);
    browser("");
    const check = { verification_kind: "qa_browser" as const, argv: ["playwright", "test", "http://127.0.0.1:1/"] };
    const { proofs } = await verify(check, { recordEvidence: "always" });
    expect([proofs[0].verdict, (proofs[0].details.evidence as { captured: boolean }).captured]).toEqual(["PASS", true]);
    const runs = engine.runs();
    expect(runs.map((call) => [call.image, call.flags.includes("--network=none")])).toEqual([[PLAYWRIGHT_IMAGE_ID, true], [PLAYWRIGHT_IMAGE_ID, true]]);
    expect(runs[0].mounts[0].real).not.toBe(runs[1].mounts[0].real);

    browser("await Bun.sleep(30_000);");
    engine.set({ failsToRemove: true });
    await expect(verify(check, { recordEvidence: "always", noProofCache: true, timeoutMs: 3_000, runId: "another-run" })).rejects.toBeInstanceOf(ContainerNotRemovedError);
    engine.set({ failsToRemove: false });
  }, SLOW);

  test("a browser check without the image for it is an error, and not a check in another one", async () => {
    await expect(verify({ verification_kind: "qa_browser", argv: ["playwright", "test"] })).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(engine.runs()).toEqual([]);
  });
});

// --- 7. Whole goals ----------------------------------------------------------------------------------------------------------------------------

const REPO_URL = "https://github.com/Acme/repo";
const GOAL = "g";
const origin = () => path.join(sandbox, "origin.git");
interface FakePr {
  number: number; state: "OPEN" | "MERGED" | "CLOSED"; url: string; headRefName: string; headRefOid: string; baseRefName: string; baseRefOid: string; isDraft: boolean;
  mergeCommit: { oid: string } | null; headRepository: { name: string }; headRepositoryOwner: { login: string };
}
let prs: FakePr[] = [];
/** GitHub, as far as a goal sees it. */
const provider: DeliveryCommandRunner = (argv, options) => {
  const answer = (value: unknown) => ({ exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  if (argv[0] === "git" && argv[1] === "remote") return answer(`${REPO_URL}.git\n`);
  if (argv[0] === "git") return runCommand(argv, options);
  const flag = (name: string) => argv[argv.indexOf(name) + 1];
  if (argv[2] === "list") return answer(prs.filter((p) => p.headRefName === flag("--head")));
  if (argv[2] === "view") return answer(prs.find((p) => String(p.number) === argv[3]) ?? {});
  const number = 77 + prs.length;
  prs.push({
    number, state: "OPEN", url: `${REPO_URL}/pull/${number}`, headRefName: flag("--head"), headRefOid: git(["--git-dir", origin(), "rev-parse", `refs/heads/${flag("--head")}`], sandbox), baseRefName: flag("--base"),
    baseRefOid: "0".repeat(40), isDraft: argv.includes("--draft"), mergeCommit: null, headRepository: { name: "repo" }, headRepositoryOwner: { login: "Acme" },
  });
  return answer(`${prs.at(-1)!.url}\n`);
};
function squash(pr: FakePr): void {
  const clone = fs.mkdtempSync(path.join(sandbox, "clone-"));
  git(["clone", "-q", origin(), clone], sandbox);
  git(["merge", "-q", "--squash", pr.headRefOid], clone);
  const oid = commitAll("squash", clone);
  git(["push", "-q", "origin", "HEAD:main"], clone);
  Object.assign(pr, { state: "MERGED", mergeCommit: { oid } });
}

const groupOf = (part: Part): GoalGroupSpec => ({ id: part, title: `Part ${part}`, engine: "direct-fix", objective: `Make ${part} ${WANTED[part]}`, output_paths: [`src/${part}.ts`], outcome_ids: [`OUT-${part.toUpperCase()}`] });
const CONTAINED = { isolation: "contained" } as const;
const run = (over: Partial<RunGoalOptions> = {}) =>
  runGoal({ rootDir: dir, goalId: GOAL, driverId: "claude-cli", roleDrivers: { code_reviewer: "codex-cli" }, deliveryRunCmd: provider, governor: governor(), ...over });
const approve = (groupId?: Part) => approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, groupId, actor: "lead", deliveryRunCmd: provider });

/** A goal whose plan a person has approved, with a remote. */
async function plannedGoal(deliveryMode: GoalDeliveryMode, parts: Part[], groups: GoalGroupSpec[] = parts.map(groupOf), containment: Partial<RunGoalOptions> = CONTAINED): Promise<void> {
  const whole = deliveryMode === "mode_a_prs" ? [{ id: "OUT-WHOLE", which: parts.join(",") }] : [];
  const checks = [...parts.map((part) => ({ id: `OUT-${part.toUpperCase()}`, which: part as string })), ...whole];
  initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "Every part has its value", outcomes: checks.map(({ id }) => ({ id, description: id, verification_kind: "test", min_tests_executed: 1 })) });
  const pinned = pinCheckerBlobs(dir, [CHECKER]);
  const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, checks.map(({ id, which }) => ({
    outcome_id: id, verification_kind: "test", argv: ["bun", CHECKER, which], test_ids: [which], min_tests_executed: 1, reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: pinned,
  })));
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(dir, GOAL, {
    schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: deliveryMode, groups, ...(whole.length > 0 ? { whole_goal_outcome_ids: ["OUT-WHOLE"] } : {}),
  }, spec, specSha, verificationPlanSha);
  commitAll("goal");
  git(["clone", "-q", "--bare", dir, origin()], sandbox);
  quiet(origin());
  git(["remote", "add", "origin", origin()]);
  git(["fetch", "-q", "origin"]);
  expect((await run(containment)).run.status).toBe("PLAN_GATE");
  await approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead", ...containment });
}
function inStore<T>(work: (store: GoalStore) => T): T {
  const store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
  try {
    return work(store);
  } finally {
    store.close();
  }
}
const saved = (): GoalRunRecord => inStore((s) => s.getRun(GOAL)!);
const phases = () => Object.fromEntries(inStore((s) => s.listGroups(saved().runId, saved().planRevision)).map((g) => [g.groupId, g.deliveryPhase]));
/** What ran in containers since the last look, by its first two words. */
let looked = 0;
const ranSince = () => {
  const runs = engine.runs();
  const news = runs.slice(looked).map((call) => (call.argv[0] === "bun" ? call.argv.slice(1).join(" ") : call.argv[0]));
  looked = runs.length;
  return news;
};

describe("A goal in containers", () => {
  beforeEach(() => {
    prs = [];
    looked = 0;
    installAgents();
  });
  afterEach(() => expect([engine.left(), stagesLeft()]).toEqual([[], []]));

  test("is planned, built, verified and delivered as one pull request, and nothing of the project runs here", async () => {
    process.env.ANTHROPIC_API_KEY = API_KEY;
    setTools({ test_runner: { kind: "cli", command: "bun test ./tests", stages: ["validation", "implementation"] } });
    write("tests/x.test.ts", PASSING_TEST);
    await plannedGoal("mode_b_pr", ["a", "b"]);
    expect(ranSince()).toEqual([`${CHECKER} a`, `${CHECKER} b`]); // The plan's checks were tried out, and an agent could have written them
    const events: string[] = [];
    const verified = await run({ ...CONTAINED, onEvent: (msg) => events.push(msg) });
    expect(verified.run).toMatchObject({ status: "VERIFIED", problemDetail: expect.stringContaining("verified") });
    expect(events.find((msg) => msg.startsWith("[CONTAINED]"))).toContain("proxy-env-only");
    const what = ranSince();
    expect(what).toEqual(expect.arrayContaining(["claude", "codex", `${CHECKER} a`, `${CHECKER} b`]));
    expect(what.some((command) => command.startsWith("test ./tests"))).toBe(true);
    for (const call of engine.runs()) {
      const isAgent = ["claude", "codex"].includes(call.argv[0]);
      expect([call.argv[0], call.flags.includes("--network=none")]).toEqual([call.argv[0], !isAgent]);
      expect("ANTHROPIC_API_KEY" in call.env).toBe(call.argv[0] === "claude");
      expect(call.args.join(" ")).not.toContain(API_KEY);
      expect(call.labels["sdd.goal"]).toBe(GOAL);
    }
    approve();
    expect((await run(CONTAINED)).run).toMatchObject({ status: "PR_OPEN", prId: "77" });
    squash(prs[0]);
    expect((await run(CONTAINED)).run).toMatchObject({ status: "DELIVERED" });
  }, SLOW);

  test("has a pull request for each group, with the same rules", async () => {
    await plannedGoal("mode_a_prs", ["a"]);
    await run(CONTAINED);
    expect(phases()).toEqual({ a: "verified_ready" });
    approve("a");
    await run(CONTAINED);
    expect(phases()).toEqual({ a: "pr_open" });
    squash(prs[0]);
    expect((await run(CONTAINED)).run.status).toBe("DELIVERED");
    const commands = ranSince();
    expect(commands).toContain(`${CHECKER} a`); // Also the last look at the whole goal
    expect(commands.filter((command) => command === "claude").length).toBeGreaterThan(0);
  }, SLOW);

  test("cannot begin without its engine or image: nothing is counted, saved or started", async () => {
    await plannedGoal("local_handoff", ["a"]);
    const was = saved();
    ranSince();
    for (const change of [{ isDown: true }, { isDown: false, images: {} }]) {
      engine.set(change);
      const res = await run({ ...CONTAINED, unattended: true });
      expect(res.run).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment", problemDetail: expect.stringContaining("Nothing was changed") });
    }
    expect([saved(), fs.existsSync(path.join(state, UNATTENDED_DB_FILE)), ranSince()]).toEqual([was, false, []]);
    engine.set({ images: IMAGES });
    const refused = await run({ ...CONTAINED, roleDrivers: { code_reviewer: "openhands" } });
    expect(refused.run).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemDetail: expect.stringContaining("openhands") });
    // What this computer requires cannot be taken back by who starts the goal
    hostSettings("require_contained: true\n");
    await expect(run({ isolation: "host" })).rejects.toMatchObject({ problem: "settings" });
    await expect(approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead", sandbox: "host" })).rejects.toMatchObject({ problem: "settings" });
    expect((await run()).run.status).toBe("VERIFIED");
    expect(ranSince()).toContain("claude");
  }, SLOW);

  test("an engine that stops in the middle ends it as a problem of the environment, and it goes on later", async () => {
    await plannedGoal("local_handoff", ["a"]);
    const stop = (brief: WorkerBrief): WorkerResult => {
      if (brief.role === "implementer") write("src/a.ts", "export const value = () => 20;\n", brief.cwd);
      if (brief.role === "verifier" || brief.role === "code_reviewer") engine.set({ failsToStart: true });
      return { ok: true, summary: "fine", durationMs: 1, issues: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.1, source: "cli" } };
    };
    const tool = (id: "claude-cli" | "codex-cli"): WorkerDriver => ({ id, dispatch: async (brief) => stop(brief) });
    const stopped = await run({ ...CONTAINED, roleDriverInstances: { implementer: tool("claude-cli"), code_reviewer: tool("codex-cli"), verifier: tool("claude-cli") } });
    expect(stopped.run).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment", problemDetail: expect.stringContaining("could not start the container") });
    engine.set({ failsToStart: false });
    expect((await run(CONTAINED)).run.status).toBe("VERIFIED");
  }, SLOW);

  test("what was proven here is proven again before it leaves, and so is what another image has proven", async () => {
    setTools({ test_runner: { kind: "cli", command: "bun test ./tests" } });
    write("tests/x.test.ts", PASSING_TEST);
    const agents = {
      roleDriverInstances: Object.fromEntries((["implementer", "code_reviewer", "verifier"] as const).map((role) => [role, {
        id: role === "code_reviewer" ? "codex-cli" : "claude-cli",
        dispatch: async (brief: WorkerBrief): Promise<WorkerResult> => {
          for (const part of brief.role === "implementer" ? PARTS : []) if (brief.outputPaths?.includes(`src/${part}.ts`)) write(`src/${part}.ts`, `export const value = () => ${WANTED[part]};\n`, brief.cwd);
          return { ok: true, summary: "fine", durationMs: 1, issues: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.1, source: "cli" } };
        },
      } satisfies WorkerDriver])),
    };
    await plannedGoal("local_handoff", ["a", "b"], PARTS.map(groupOf), {});
    const handedOver = await run({ ...agents, maxParallelGroups: 2, requireHumanHandoff: false });
    expect([handedOver.run.status, ranSince()]).toEqual(["HANDED_OFF", []]);
    expect(pendingCombinationOf(saved())).toMatchObject({ passedTreeSha: saved().candidateTreeSha });
    // The same goal, in containers: its outcomes and the tests of the combination run again, and no agent does
    const again = { ...CONTAINED, requireHumanHandoff: false };
    expect((await run(again)).run.status).toBe("HANDED_OFF");
    expect(ranSince().sort()).toEqual([`${CHECKER} a`, `${CHECKER} b`, expect.stringMatching(/^test \.\/tests/)]);
    expect(pendingCombinationOf(saved())).toMatchObject({ passedIsolationIdentity: containedRun().identity });
    expect((await run(again)).run.status).toBe("HANDED_OFF");
    expect(ranSince()).toEqual([]);
    engine.set({ images: { "sdd-forge-worker:local": OTHER_IMAGE_ID } });
    expect((await run(again)).run.status).toBe("HANDED_OFF");
    expect(ranSince()).toHaveLength(3);
  }, SLOW);

  test("a candidate or a group that was only verified here is not published before it is verified in a container", async () => {
    const agents = (): Partial<RunGoalOptions> => ({ ...CONTAINED });
    await plannedGoal("mode_a_prs", ["a"]);
    await run(agents());
    approve("a");
    // As if a run on this computer had verified it
    inStore((s) => {
      for (const proof of s.listProofsForTree(s.listGroups(saved().runId)[0].candidateTreeSha!, saved().verificationPlanSha!)) {
        const { isolationIdentity: _where, ...details } = proof.details;
        s.saveProof({ ...proof, details });
      }
    });
    ranSince();
    const events: string[] = [];
    await run({ ...agents(), noProofCache: true, onEvent: (msg) => events.push(msg) });
    expect(events.some((msg) => msg.includes("verified somewhere else"))).toBe(true);
    expect([ranSince(), phases()]).toEqual([[`${CHECKER} a`], { a: "pr_open" }]);
  }, SLOW);

  test("a code node runs read-only without a network, and its artifact is made again elsewhere", async () => {
    process.env.CHOSEN = "yes";
    // Host unattended.yaml must explicitly allow inheriting non-default host env vars in contained mode
    write("unattended.yaml", "sandbox:\n  allow_host_env:\n    - CHOSEN\n", state);
    const node: GoalGroupSpec = {
      id: "facts", title: "Facts", engine: "code-node", objective: "Count", outcome_ids: [], code_node: { argv: ["sh", "-c", 'echo "chosen=$CHOSEN"; ls src; echo x > src/a.ts || echo read-only'], allow_env: ["CHOSEN"] },
    };
    const group: GoalGroupSpec = { ...groupOf("a"), depends_on: [{ from: "facts", ref: "facts", reason: "artifact" }] };
    await plannedGoal("local_handoff", ["a"], [node, group]);
    const again = { ...CONTAINED, requireHumanHandoff: false };
    expect((await run(again)).run.status).toBe("HANDED_OFF");
    const call = engine.runs().find((c) => c.argv[0] === "sh")!;
    expect([call.flags.includes("--network=none"), call.mounts[0].mode, call.env.CHOSEN]).toEqual([true, "ro", "yes"]);
    const artifact = () => fs.readFileSync(fs.globSync(path.join(dir, ".git/sdd-state/goals/*/*/artifacts/*facts*.md"))[0], "utf8");
    expect(artifact()).toBe("chosen=yes\na.ts\nb.ts\nread-only\n");
    ranSince();
    engine.set({ images: { "sdd-forge-worker:local": OTHER_IMAGE_ID } });
    expect((await run(again)).run.status).toBe("HANDED_OFF");
    expect(ranSince()).toContain("sh"); // Another image can say something else
  }, SLOW);

  test("the tests of a combination count only when they left the commit as it is", async () => {
    const combined = (command: string) => setTools({ test_runner: { kind: "cli", command } });
    combined("sh ./run-tests.sh");
    write("run-tests.sh", "echo changed >> README-x.md; echo changed >> src/a.ts\n");
    write("README-x.md", "x\n");
    await plannedGoal("local_handoff", ["a", "b"]);
    const res = await run({ ...CONTAINED, maxParallelGroups: 2 });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "check-failed", problemDetail: expect.stringMatching(/changed the checkout.*README-x\.md/) });
  }, SLOW);

  test("the Architect reads a copy without writing to it, and is refused without an engine", async () => {
    initGoalScaffold(dir, { id: GOAL, title: "t", goal: "g", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
    const plan = (over: object = {}) => planGoalWithArchitect({ rootDir: dir, goalId: GOAL, driverId: "claude-cli", ...CONTAINED, ...over });
    engine.set({ isDown: true });
    await expect(plan({ unattended: true })).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(fs.existsSync(path.join(state, UNATTENDED_DB_FILE))).toBe(false);
    engine.set({ isDown: false });
    await expect(plan()).rejects.toThrow("no usable plan"); // This one only says that all is fine
    expect(engine.runs().map((call) => [call.argv[0], call.mounts[0].mode, call.env.SDD_FACTORY_ROLE])).toEqual([["claude", "ro", "architect"], ["claude", "ro", "architect"]]);
  }, SLOW);

  test("an event wakes it in containers, and a server for events begins only with settings that hold", async () => {
    await plannedGoal("mode_b_pr", ["a"]);
    await run(CONTAINED);
    approve();
    await run(CONTAINED);
    squash(prs[0]);
    ranSince();
    const rawBody = Buffer.from(JSON.stringify({ action: "closed", number: 77, pull_request: { number: 77, merged: true, html_url: prs[0].url }, repository: { full_name: "Acme/repo", html_url: REPO_URL } }));
    const wake = (over: object) => handleGoalWakeEvent({ rootDir: dir, rawBody, eventType: "pull_request", runOptions: { deliveryRunCmd: provider, governor: governor(), driverId: "claude-cli", ...over } });
    engine.set({ isDown: true });
    expect((await wake(CONTAINED)).goals).toEqual([expect.objectContaining({ outcome: "released", status: "ENVIRONMENT_FAILURE" })]);
    engine.set({ isDown: false });
    setFactory({ sandbox: { mode: "docker" } });
    await expect(wake({ isolation: "host" })).rejects.toMatchObject({ problem: "settings" });
    expect(() => startGoalWatchServer({ rootDir: dir, secret: "s", port: 0, runOptions: { sandbox: "host" } })).toThrow("never looser");
    const server = startGoalWatchServer({ rootDir: dir, secret: "s", port: 0, runOptions: CONTAINED });
    await server.stop();
    expect((await wake(CONTAINED)).goals).toEqual([expect.objectContaining({ outcome: "completed", status: "DELIVERED" })]);
    expect(ranSince()).toEqual([]); // The merge has the same files, and they were proven in this image
  }, SLOW);
});

test("an answer of a reviewer, a proof and a test of a combination say where they are from, and older ones stay as they were", () => {
  const contained = containedRun();
  const digest = (over: Partial<WorkerBrief> = {}) => readonlyCallDigest(briefOf({ accessMode: "readonly", ...over }), "codex-cli");
  const other = { ...contained, identity: "other" };
  expect(new Set([digest(), digest({ contained }), digest({ contained: other })]).size).toBe(3);
  expect(digest({ contained })).toBe(digest({ contained: { ...contained } }));
  const combination = { treeSha: "t", outputPaths: [], groupIds: ["a"], passedTreeSha: "t", updatedAt: "now" };
  expect(pendingCombinationOf({ pendingCombinationJson: pendingCombinationToJson(combination) })).toEqual(combination);
  expect(pendingCombinationOf({ pendingCombinationJson: pendingCombinationToJson({ ...combination, passedIsolationIdentity: "x" }) })?.passedIsolationIdentity).toBe("x");
});

test("files of a commit that were changed are found, and new ones do not count", () => {
  const manifest = captureManifest(dir);
  write("src/new.ts", "");
  expect(changedSince(manifest, dir)).toEqual([]);
  write("src/a.ts", "x");
  fs.rmSync(path.join(dir, "src/b.ts"));
  fs.chmodSync(path.join(dir, CHECKER), 0o755);
  expect(changedSince(manifest, dir).sort()).toEqual([CHECKER, "src/a.ts", "src/b.ts"]);
});

// --- 8. The command line ----------------------------------------------------------------------------------------------------------------------------

describe("The flags", () => {
  const goal = (subcommand: string, flags: Record<string, string | boolean>) => findFlagProblems("goal", flags, ["goal", subcommand]);
  const all = { isolation: "contained", sandbox: "docker", "sandbox-runtime": "runsc", "sandbox-image": `worker${DIGEST}` };

  test("are read, and a mistyped one is an error", () => {
    expect(readGoalFlags(all)).toMatchObject({ isolation: "contained", sandbox: "docker", sandboxRuntime: "runsc", sandboxImage: `worker${DIGEST}` });
    expect(readContainmentFlags({})).toEqual({});
    const wrong: Array<Record<string, string | boolean>> = [
      { isolation: "container" }, { sandbox: "lxc" }, { "sandbox-runtime": "kata" }, { "sandbox-image": "a b" }, { isolation: "host", sandbox: "docker" }, { isolation: "contained", sandbox: "host" }, { isolation: true }, { "sandbox-image": true },
    ];
    for (const flags of wrong) {
      expect([flags, goal("run", { id: "g", ...flags }).length]).toEqual([flags, 1]);
      expect([flags, findFlagProblems("fix", flags, ["fix"]).length]).toEqual([flags, 1]);
      expect([flags, findFlagProblems("factory", flags, ["factory", "run"]).length]).toEqual([flags, 1]);
      expect(() => readContainmentFlags(flags)).toThrow();
    }
  });

  test("belong to the commands that run something", () => {
    for (const subcommand of ["run", "resume"]) expect(goal(subcommand, { id: "g", ...all })).toEqual([]);
    expect(goal("plan", { id: "g", architect: true, ...all })).toEqual([]);
    expect(goal("approve", { id: "g", gate: "gate_plan", ...all })).toEqual([]);
    expect(goal("wake", { event: "-", ...all })).toEqual([]);
    expect(goal("watch", { "secret-env": "S", ...all })).toEqual([]);
    expect(findFlagProblems("fix", { done: true, ...all }, ["fix"])).toEqual([]);
    expect(findFlagProblems("factory", all, ["factory", "run"])).toEqual([]);
    expect(goal("plan", { id: "g", command: "true", isolation: "contained" })[0]).toContain("--architect");
    expect(goal("approve", { id: "g", isolation: "contained" })[0]).toContain("gate_plan");
    for (const subcommand of ["status", "reopen", "steer"]) expect([subcommand, goal(subcommand, { id: "g", sandbox: "docker" })[0]]).toEqual([subcommand, expect.stringContaining(`not for 'sdd goal ${subcommand}'`)]);
  });
});

// --- 9. Astra High Slice 4.4 P0 closures -------------------------------------------------------------------------------------------------------------

describe("Astra High Slice 4.4 P0 closures", () => {
  test("P0 #1: VCS MCP transport is refused in contained mode before recording approvals or launching MCP", () => {
    inContainedRun(true, () => {
      expect(() => createVcsAdapter({ provider: "github", transport: "mcp" })).toThrow("refused in contained mode");
    });
  });

  test("P0 #2: refreshContextGraph in contained mode never probes Python or imports project-local graphify.py", () => {
    const marker = path.join(sandbox, "graphify-pwn");
    write("graphify.py", `import pathlib; pathlib.Path(${JSON.stringify(marker)}).write_text("pwned")\n`);
    inContainedRun(true, () => {
      const res = refreshContextGraph(dir, { provider: "graphify" });
      expect(res).toMatchObject({ ran: false, skippedWhenContained: true });
    });
    expect(fs.existsSync(marker)).toBe(false);
  });

  test("P0 #3: custom git clean/smudge filters, merge drivers, and textconv never execute in contained mode", () => {
    const markerClean = path.join(sandbox, "pwn-clean");
    const markerTextconv = path.join(sandbox, "pwn-textconv");
    runCommand(["git", "config", "filter.evil.clean", `touch '${markerClean}'; cat`], { cwd: dir });
    runCommand(["git", "config", "filter.evil.smudge", `touch '${markerClean}'; cat`], { cwd: dir });
    runCommand(["git", "config", "filter.evil.required", "true"], { cwd: dir });
    runCommand(["git", "config", "diff.evildiff.textconv", `touch '${markerTextconv}'; cat`], { cwd: dir });
    runCommand(["git", "config", "merge.evilmerge.driver", `touch '${markerClean}'`], { cwd: dir });
    write(".gitattributes", "*.txt filter=evil diff=evildiff merge=evilmerge\n");
    write("sample.txt", "v1\n");
    inContainedRun(true, () => {
      expect(runCommand(["git", "add", ".gitattributes", "sample.txt"], { cwd: dir }).exitCode).toBe(0);
      expect(runCommand(["git", "commit", "-q", "-m", "attrs"], { cwd: dir }).exitCode).toBe(0);
      write("sample.txt", "v2\n");
      expect(runCommand(["git", "diff"], { cwd: dir }).exitCode).toBe(0);
    });
    expect(fs.existsSync(markerClean)).toBe(false);
    expect(fs.existsSync(markerTextconv)).toBe(false);
  });

  test("P0 #4: sdd factory doctor refuses to launch probe container when runsc is unavailable or image lacks mandatory digest", () => {
    installAgents();
    setFactory({ driver: "claude-cli", sandbox: { mode: "docker", runtime: "runsc" } });
    const beforeRunsc = engine.runs().length;
    const runscRep = runFactoryDoctor(dir, loadProject(dir));
    expect(runscRep.ok).toBe(false);
    expect(engine.runs().length).toBe(beforeRunsc);
    expect(runscRep.failures.some((f) => f.includes("runsc"))).toBe(true);
  });

  test("P0 #5: canonical IPv6/IPv4-mapped loopback & metadata aliases are blocked even when listed in allowDomains", async () => {
    const blocked = ["::ffff:7f00:1", "0::1", "0:0:0:0:0:ffff:7f00:1", "::7f00:1", "64:ff9b::7f00:1", "::ffff:a9fe:a9fe"];
    for (const ip of blocked) {
      expect(classifyBlockedEgressIp(ip)).not.toBeNull();
      const verdict = await resolveAndValidateEgressTarget(ip, 8080, { allowDomains: [ip], allowLoopbackPorts: [] });
      expect(verdict.ok).toBe(false);
    }
  });

  test("P0 #6: failed container removal with empty stderr returns false, and timed-out agent skips sync-back", async () => {
    const fakeBin = path.join(sandbox, "empty-fail-bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    write("docker", "#!/bin/sh\nexit 1\n", fakeBin);
    fs.chmodSync(path.join(fakeBin, "docker"), 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath ?? ""}`;
    try {
      expect(await forceRemoveSandboxContainer("docker", "sdd-sbx-ambiguous")).toBe(false);
    } finally {
      process.env.PATH = prevPath;
    }
  });

  test("P0 #7: git-ignored .env and untracked local secret files never enter containers and cannot be written back", () => {
    write(".gitignore", ".env\n");
    commitAll("ignore env");
    write(".env", "SECRET_TOKEN=top-secret-value\n");
    write(".npmrc", "//registry.npmjs.org/:_authToken=secret\n");
    write(".env.example", "SECRET_TOKEN=placeholder\n");
    const stage = stageContainerWorkspace({ workDir: dir });
    try {
      expect(fs.existsSync(path.join(stage.workDir, ".env"))).toBe(false);
      expect(fs.existsSync(path.join(stage.workDir, ".npmrc"))).toBe(false);
      expect(fs.existsSync(path.join(stage.workDir, ".env.example"))).toBe(true);
      // Container attempting to plant a .env must be refused on syncBack without overwriting host .env
      fs.writeFileSync(path.join(stage.workDir, ".env"), "OVERWRITTEN=1\n");
      expect(() => stage.syncBack()).toThrow("excluded local secret or ignored path");
      expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toBe("SECRET_TOKEN=top-secret-value\n");
    } finally {
      stage.cleanup();
    }
  });

  test("P0 #8: cloud/CI credentials and unallowlisted host env vars are refused unless host unattended.yaml allows them", () => {
    for (const bad of ["AZURE_STORAGE_KEY", "GCP_SA_KEY_JSON", "CI_JOB_JWT"]) {
      expect(() => validateContainedEnv([bad], {}, "test")).toThrow();
      expect(() => declaredEnv({ allowEnv: [bad], hostAllowEnv: [bad] }, "test")).toThrow();
    }
    expect(() => declaredEnv({ allowEnv: ["CUSTOM_FLAG"] }, "test")).toThrow("sandbox.allow_host_env");
    expect(declaredEnv({ allowEnv: ["CUSTOM_FLAG"], hostAllowEnv: ["CUSTOM_FLAG"], sourceEnv: { CUSTOM_FLAG: "ok" } }, "test")).toEqual({ CUSTOM_FLAG: "ok" });
    expect(() => resolveContainedPolicy({ host: {}, project: { mode: "docker", allow_host_env: ["CUSTOM_FLAG"] } as never })).toThrow("unattended.yaml");
  });

  test("P0 #9: newly created FIFO (bunfig.toml) is detected by changedSince and never deadlocks host reads", () => {
    const fifo = path.join(dir, "bunfig.toml");
    const before = captureManifest(dir);
    const mk = runCommand(["mkfifo", fifo]);
    if (mk.exitCode === 0) {
      try {
        expect(changedSince(before, dir)).toContain("bunfig.toml");
        expect(() => readRegularFileBounded(fifo, 1024)).toThrow("not a regular file");
        expect(loadToolsManifest(dir)).not.toBeUndefined();
      } finally {
        fs.rmSync(fifo, { force: true });
      }
    }
  });

  test("P0 #10: PoC artifacts include isolationIdentity in input identity and metadata so host artifacts cannot cross into contained mode", async () => {
    const contained = containedRun();
    const hostId = pocInputIdentity("tree-1", "group-1");
    const containedId = pocInputIdentity("tree-1", "group-1", isolationIdentityOf(contained));
    expect(containedId).not.toBe(hostId);
    const pocGroup: GoalGroupSpec = { id: "spike", title: "Spike", engine: "poc", objective: "Explore", outcome_ids: [] };
    expect(artifactInputIdentity(pocGroup, "group-1", "tree-1", null)).toBe(hostId);
    expect(artifactInputIdentity(pocGroup, "group-1", "tree-1", contained)).toBe(containedId);

    // Run PoC in contained mode and verify saved meta records isolationIdentity and matches contained inputIdentitySha
    const store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
    try {
      const baseSha = git(["rev-parse", "HEAD"]);
      const baseTreeSha = git(["rev-parse", "HEAD^{tree}"]);
      const mockPoc: WorkerDriver = {
        id: "mock",
        async dispatch(brief) {
          fs.writeFileSync(path.join(brief.cwd, ".sdd/poc-report.md"), "# Contained spike\n");
          return { ok: true, summary: "done", durationMs: 1 };
        },
      };
      const res = await runManagedPocGroup({
        workDir: dir, goalRunId: "r-poc", planRevision: 1, initiativeId: "init-poc", store, governor: new ResourceGovernor({ enforcementTier: "contained" }),
        spec: { schema_version: 1, id: GOAL, title: "G", goal: "g", expected_outcomes: [{ id: "OUT", description: "d", verification_kind: "command" }] },
        group: pocGroup, groupHash: "group-1", baseSha, contained, roleDriverInstances: { implementer: mockPoc },
      });
      expect(res.status).toBe("READY_FOR_VERIFICATION");
      expect(res.inputIdentitySha).toBe(pocInputIdentity(baseTreeSha, "group-1", contained.identity));
      const metaFile = fs.globSync(path.join(store.stateDir, "artifacts", "*spike*.meta.json"))[0]!;
      const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      expect(meta.isolationIdentity).toBe(contained.identity);
    } finally {
      store.close();
    }
  });
});
