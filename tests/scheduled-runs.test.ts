import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateRunFriction } from "../src/evolve.ts";
import { buildWorkspaceInbox, formatWorkspaceInbox } from "../src/factory/operations.ts";
import { runFactory, type RunFactoryOptions } from "../src/factory/orchestrator.ts";
import { readIncidents } from "../src/factory/incidents.ts";
import { computeWorkspaceChangeFingerprint, readRunLedger } from "../src/factory/reliability.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const write = (dir: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};

function makeProduct(): string {
  const dir = createTempStarterRepo("sdd-scheduled-");
  tempDirs.push(dir);
  const { config } = loadProject(dir);
  config.factory = { ...config.factory, driver: "mock", worktree_isolation: false, vcs: { provider: "disabled" } };
  write(dir, ".sdd/config.yaml", Bun.YAML.stringify(config, null, 2));
  return dir;
}

const pass = (): WorkerResult => ({ ok: true, summary: "done", durationMs: 1 });
const loginMissing = (): WorkerResult => ({ ok: false, summary: "401", error: "Not logged in", failureKind: "environment", durationMs: 1 });
const reviewSaysNo = (brief: WorkerBrief): WorkerResult =>
  brief.role === "reviewer_spec"
    ? { ok: false, summary: "no", durationMs: 1, issues: [{ id: "R-1", axis: "spec", severity: "blocking", description: "Refunds still wrong", evidence: "src/total.ts:2", status: "open" }] }
    : pass();

/** One run of a schedule: what it ended with, and how many agents it paid for. */
async function tick(dir: string, agent: (brief: WorkerBrief) => WorkerResult, options: Partial<RunFactoryOptions> = {}) {
  let agents = 0;
  const result = await runFactory({
    rootDir: dir,
    driverId: "mock",
    autonomyRung: "full-autopilot",
    ifChanged: true,
    enforceStageGatekeepers: false,
    verifyOutputFilesOnDisk: false,
    mockHandler: (brief) => (agents++, agent(brief)),
    ...options,
  });
  return { result, agents };
}

function cli(dir: string, ...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "factory", ...args, "--root", dir], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}
const SCHEDULED = ["--driver", "mock", "--rung", "draft", "--if-changed", "--skip-gatekeepers", "--skip-disk", "--yes", "--force"];

describe("A scheduled run (--if-changed) of a product that got stuck", () => {
  test("starts no agent until something changes, and says that it is still blocked", async () => {
    const dir = makeProduct();
    expect((await tick(dir, reviewSaysNo)).result).toMatchObject({ status: "BLOCKED", problem: { code: "repair-gave-up" } });
    const incidents = readIncidents(dir).length;

    for (let night = 0; night < 2; night++) {
      const { result, agents } = await tick(dir, reviewSaysNo);
      expect(agents).toBe(0);
      expect(result.status).toBe("NO_CHANGE");
      expect(result.blockedReason).toContain("still BLOCKED");
      expect(result.blockedReason).toContain("1 blocking issue(s) remain");
    }
    expect(readRunLedger(dir).map((r) => r.status)).toEqual(["BLOCKED", "NO_CHANGE", "NO_CHANGE"]);
    expect(readIncidents(dir)).toHaveLength(incidents);

    write(dir, "src/total.ts", "export const total = 2;\n");
    const repaired = await tick(dir, pass);
    expect(repaired.result.status).toBe("DONE");
    expect(repaired.agents).toBeGreaterThan(0);
  });

  test("goes on when a setting is changed instead of the code", async () => {
    const dir = makeProduct();
    await tick(dir, reviewSaysNo);
    fs.appendFileSync(path.join(dir, ".sdd/tools.yaml"), "\n# changed\n");
    expect((await tick(dir, pass)).result.status).toBe("DONE");
  });

  test("a person who starts it by hand gets new repair rounds", async () => {
    const dir = makeProduct();
    await tick(dir, reviewSaysNo);
    expect((await tick(dir, reviewSaysNo, { ifChanged: false })).agents).toBeGreaterThan(0);
    expect((await tick(dir, reviewSaysNo)).agents).toBe(0);
  });

  test("tries again when the cause can pass by itself, also after it was stuck before", async () => {
    const dir = makeProduct();
    await tick(dir, reviewSaysNo);
    expect((await tick(dir, loginMissing, { ifChanged: false })).result.problem?.code).toBe("environment");
    expect((await tick(dir, loginMissing)).agents).toBeGreaterThan(0);
    expect((await tick(dir, pass)).result.status).toBe("DONE");
  });

  test("stays in the inbox and in the analysis after a run, however many runs were skipped", async () => {
    const dir = makeProduct();
    await tick(dir, reviewSaysNo);
    await tick(dir, reviewSaysNo);
    expect(readRunLedger(dir).at(-1)!.status).toBe("NO_CHANGE");
    expect(buildWorkspaceInbox(dir).actionRequired[0]).toMatchObject({ lastRunStatus: "BLOCKED", reason: expect.stringContaining("halted with BLOCKED") });
    expect(evaluateRunFriction(dir, loadProject(dir)).status).toBe("BLOCKED");
  });

  test("on the command line it is no success, while a finished product is one", async () => {
    const stuck = makeProduct();
    await tick(stuck, reviewSaysNo);
    const blocked = cli(stuck, "run", ...SCHEDULED);
    expect(blocked).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("still BLOCKED") });

    const finished = makeProduct();
    await tick(finished, pass);
    expect(cli(finished, "run", ...SCHEDULED)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("NO_CHANGE") });
  }, 30_000);

  test("an approval given with --if-changed counts", async () => {
    const dir = makeProduct();
    expect((await tick(dir, pass, { autonomyRung: "draft" })).result.status).toBe("PAUSED_AT_GATE");
    const approved = cli(dir, "resume", "--approve", "gate_6_promote", "--actor", "Ann", ...SCHEDULED);
    expect(approved.stdout).toContain("status=DONE");
    expect(loadProject(dir).context.gates.gate_6_promote).toMatchObject({ status: "approved", approvers: [expect.objectContaining({ actor: "Ann" })] });
  }, 30_000);
});

test("a file that Git does not know yet counts with its content", () => {
  const dir = makeProduct();
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "baseline"]]) Bun.spawnSync(["git", ...args], { cwd: dir });
  const now = () => computeWorkspaceChangeFingerprint(dir, loadProject(dir));
  write(dir, "app/page.ts", "one");
  const before = now();
  write(dir, ".sdd/audit/notes.tsv", "The Factory's own record\n");
  expect(now()).toBe(before);
  write(dir, "app/page.ts", "two");
  expect(now()).not.toBe(before);
});

describe("factory inbox --quiet", () => {
  test("prints nothing when nobody is needed, and only what needs a person otherwise", async () => {
    const dir = makeProduct();
    await tick(dir, pass);
    expect(formatWorkspaceInbox(buildWorkspaceInbox(dir))).toContain("HEALTHY");
    expect(cli(dir, "inbox", "--quiet")).toEqual({ exitCode: 0, stdout: "", stderr: "" });

    const stuck = makeProduct();
    await tick(stuck, reviewSaysNo);
    const { stdout } = cli(stuck, "inbox", "--quiet");
    expect(stdout).toContain("halted with BLOCKED");
    expect(stdout).not.toContain("HEALTHY / COMPLETED");
  }, 30_000);

  test("is not silent when it could not look", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-no-products-"));
    tempDirs.push(empty);
    expect(formatWorkspaceInbox(buildWorkspaceInbox(empty), { quiet: true })).toBe(`No data products found in ${empty}.`);

    const broken = makeProduct();
    const { config } = loadProject(broken);
    write(broken, ".sdd/config.yaml", Bun.YAML.stringify({ ...config, domain_packs: [{ id: "no-such-pack", path: "packs/none.yaml" }] }, null, 2));
    expect(() => loadProject(broken)).toThrow();
    expect(formatWorkspaceInbox(buildWorkspaceInbox(broken), { quiet: true })).toContain("Cannot be read: Domain pack 'no-such-pack' not found");
  });
});
