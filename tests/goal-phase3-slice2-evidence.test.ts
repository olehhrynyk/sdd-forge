import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test as bunTest } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBlackBoxQa } from "../src/black-box-qa.ts";
import { findFlagProblems, readGoalFlags } from "../src/cli-flags.ts";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { approveGoalPlan, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import { captureFailureEvidence, findPlanRecordingFlag, isDisposableTarget, recordableCheck } from "../src/goal/evidence-capture.ts";
import { reconcileStaleRecordings, sha256Of } from "../src/goal/evidence-quota.ts";
import { findModeATransitiveArtifactWarnings, saveExecutionPlan } from "../src/goal/plan.ts";
import { formatDraftedPlan } from "../src/goal/plan-report.ts";
import { buildEscalationDossier, fingerprintRootCause, renderEscalationDossier, type RootCauseInput } from "../src/goal/root-cause.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { nextStopTime, stopClock } from "../src/goal/stop-clock.ts";
import { type EvidenceReservationInput, getProcessStartTime, GoalStore, ownCommitsOf } from "../src/goal/store.ts";
import type { GoalExecutionPlan, GoalGroupDependency, GoalGroupSpec, GoalOutcomeIntent, GoalRunRecord, OutcomeProofRecord, VerificationBinding } from "../src/goal/types.ts";
import { verifyCandidateOutcomes, type VerifyCandidateOptions } from "../src/goal/verification.ts";
import { loadProject } from "../src/loader.ts";
import { cleanStalePendingDirs, createScopedPendingDir, ensureSelfGitignoredEvidenceDir, EVIDENCE_PRIVACY_DISCLAIMER, removeScopedPendingDir, scopedPendingDirPath } from "../src/qa-evidence.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/** Recordings of failures: their folders, their limits and who may ask for them. And what came with that slice. */

const GOAL = "g";
const RUN = "goal-g-1";
const NOW = "2026-12-01T00:00:00.000Z";
const SLOW = 120_000;
const CLUSTER = "a".repeat(16);
const RUNNER = "node_modules/@playwright/test/cli.js";
/** `src/a.ts` has to return 20. Writes a line for each time it ran, and a "video" when it is told where to. */
const PLAYWRIGHT = `import fs from "node:fs";
const args = process.argv.slice(2);
const output = args.find((a) => a.startsWith("--output="))?.slice("--output=".length);
fs.appendFileSync(process.env.PW_LOG, (output ? "recorded" : "plain") + "\\n");
const value = (await import(process.cwd() + "/src/a.ts")).value();
const ok = value === 20 || Boolean(output && process.env.SECOND_PASSES);
if (output) {
  fs.mkdirSync(output + "/case", { recursive: true });
  fs.writeFileSync(output + "/case/video.webm", "video of " + value);
  fs.symlinkSync(process.env.PW_LOG, output + "/a-link.webm");
}
if (!ok) console.error("Expected: 20\\nReceived: " + value);
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: ["a"], failedIds: ok ? [] : ["a"], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;
const SCAN = `import fs from "node:fs";
fs.appendFileSync(process.env.SCAN_LOG, "ran\\n");
console.log(fs.readdirSync(".").length > 0 ? "files" : "none");
`;

/** As in the tests of phase 2B: every scenario with a whole goal is a process of its own, next to the others, because it starts hundreds of git processes one after another. */
const HERE = "SDD_TEST_SCENARIO";
const own = process.env[HERE];
let free = Math.max(2, Math.min(os.availableParallelism(), 16));
const inLine: Array<() => void> = [];
function scenario(name: string, work: () => Promise<void>): void {
  if (own !== undefined) {
    if (own === name) bunTest(name, work, SLOW);
    return;
  }
  bunTest.concurrent(name, async () => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => inLine.push(resolve));
    try {
      const proc = Bun.spawn([process.execPath, "test", import.meta.path], { cwd: REPO_ROOT, env: { ...process.env, [HERE]: name, NO_COLOR: "1" }, stdout: "ignore", stderr: "pipe" });
      const said = await new Response(proc.stderr).text();
      if ((await proc.exited) !== 0 || !said.includes(" 1 pass")) throw new Error(said);
    } finally {
      const next = inLine.shift();
      if (next) next();
      else free++;
    }
  }, 2 * SLOW);
}
/** All others run in this process, one after another. */
const test = (name: string, work: () => void | Promise<void>, timeoutMs?: number): void => {
  if (own === undefined) bunTest(name, work, timeoutMs);
};

let template: string;
let sandbox: string;
let dir: string;
const before = { SDD_STATE_DIR: process.env.SDD_STATE_DIR, SDD_GLOBAL_STATE_DIR: process.env.SDD_GLOBAL_STATE_DIR };
const events: string[] = [];

const git = (args: string[], cwd = dir): string => {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
};
const write = (rel: string, content: string, root = dir) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};
const commitAll = (message: string, cwd = dir): string => {
  git(["add", "-A"], cwd);
  git(["commit", "-qm", message], cwd);
  return git(["rev-parse", "HEAD"], cwd);
};
const source = (value: number, more = "") => `export const value = () => ${value};${more}\n`;
const linesOf = (file: string): string[] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-3-slice2-template-"));
  write("src/a.ts", source(0));
  write("src/b.ts", source(0));
  write(RUNNER, PLAYWRIGHT);
  write("scripts/scan.ts", SCAN);
  write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities: {} }, null, 2));
  git(["init", "-q", "-b", "main"]);
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"]]) git(["config", key, value]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
/** A project of its own for every test of the `describe` that calls it. */
const eachInSandbox = () => {
  beforeEach(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-3-slice2-")));
    dir = path.join(sandbox, "project");
    fs.cpSync(template, dir, { recursive: true });
    delete process.env.SDD_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
    events.length = 0;
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(sandbox, { recursive: true, force: true });
  });
};
if (own !== undefined) eachInSandbox();

const projectId = () => loadProject(dir).config.project.id;
async function withStore<T>(work: (store: GoalStore) => T | Promise<T>): Promise<T> {
  const store = new GoalStore(dir, projectId(), GOAL);
  try {
    return await work(store);
  } finally {
    store.close();
  }
}

// --- Folders ----------------------------------------------------------------------------------------------------------

describe("The staging folder of a recording", () => {
  eachInSandbox();
  const file = (folder: string) => {
    fs.writeFileSync(path.join(folder, "video.webm"), "x");
    return path.join(folder, "video.webm");
  };

  test("belongs to one recording: neither a start nor an end of another one touches it", () => {
    const root = path.join(sandbox, "reports");
    const [one, two, other] = [createScopedPendingDir(root, "run-1", "a"), createScopedPendingDir(root, "run-1", "b"), createScopedPendingDir(root, "run-2", "a")];
    const kept = [one, two, other].map(file);
    ensureSelfGitignoredEvidenceDir(root);
    expect(createScopedPendingDir(root, "run-3", "a")).toBe(scopedPendingDirPath(root, "run-3", "a"));
    expect(kept.every((f) => fs.existsSync(f))).toBe(true);

    removeScopedPendingDir(root, one);
    expect(kept.map((f) => fs.existsSync(f))).toEqual([false, true, true]);
    removeScopedPendingDir(root, two);
    expect([fs.existsSync(path.dirname(two)), fs.existsSync(kept[2])]).toEqual([false, true]);
    removeScopedPendingDir(root, two); // Once more is nothing to do
    expect(fs.readFileSync(path.join(root, "evidence/.gitignore"), "utf8")).toContain("*");
  });

  test("two ids never share a folder, and none leads out of it", () => {
    const root = path.join(sandbox, "reports");
    const pending = path.join(root, "evidence/.pending");
    const ids = ["a/b", "a-b", "..", "../..", "a b", ".hidden", "x".repeat(300)];
    const dirs = ids.map((id) => createScopedPendingDir(root, id, id));
    expect(new Set(dirs).size).toBe(ids.length);
    for (const made of dirs) expect(path.dirname(path.dirname(made))).toBe(pending);
    expect(() => createScopedPendingDir(root, " ", "a")).toThrow("empty");

    for (const foreign of [pending, path.dirname(dirs[0]), path.join(dirs[0], "deeper"), path.join(root, "evidence"), root, path.join(pending, "..", "..", "x")]) {
      expect(() => removeScopedPendingDir(root, foreign)).toThrow("Refused");
    }
    expect(dirs.every((made) => fs.existsSync(made))).toBe(true);
  });

  test("a symlink on the way is refused, and what is behind it stays", () => {
    const root = path.join(sandbox, "reports");
    const outside = path.join(sandbox, "outside");
    fs.mkdirSync(path.join(outside, "a"), { recursive: true });
    fs.mkdirSync(path.join(ensureSelfGitignoredEvidenceDir(root), ".pending"));
    fs.symlinkSync(outside, path.join(root, "evidence/.pending/run-1"));
    expect(() => createScopedPendingDir(root, "run-1", "a")).toThrow("symlink");
    expect(() => removeScopedPendingDir(root, scopedPendingDirPath(root, "run-1", "a"))).toThrow("Refused");
    expect(cleanStalePendingDirs(path.join(root, "evidence"), () => false)).toEqual([]);
    expect(fs.existsSync(path.join(outside, "a"))).toBe(true);
  });

  test("only what is surely dead is cleaned up", () => {
    const root = path.join(sandbox, "reports");
    const [dead, live] = [createScopedPendingDir(root, "run-1", "a"), createScopedPendingDir(root, "run-1", "b")];
    expect(cleanStalePendingDirs(path.join(root, "evidence"), (run, scope) => `${run}/${scope}` !== "run-1/a")).toEqual(["run-1/a"]);
    expect([fs.existsSync(dead), fs.existsSync(live)]).toEqual([false, true]);
    expect(cleanStalePendingDirs(path.join(sandbox, "nowhere"), () => false)).toEqual([]);
  });

  test("QA runs that share a report folder leave each other's recordings alone", async () => {
    const target = path.join(sandbox, "target");
    write("ui.spec.ts", "// The runner is a script here\n", target);
    // Each one says while it runs which folders are there
    write("bin/playwright", `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const output = process.argv.find((a) => a.startsWith("--output=")).slice("--output=".length);
fs.writeFileSync(path.join(output, "video.webm"), "x");
Bun.sleepSync(150);
if (!fs.existsSync(path.join(output, "video.webm"))) process.exit(0); // Somebody took it away: then the finding is gone too
process.exit(1);
`, target);
    fs.chmodSync(path.join(target, "bin/playwright"), 0o755);
    const server = Bun.serve({ port: 0, fetch: () => new Response("<html><body>hi</body></html>", { headers: { "content-type": "text/html" } }) });
    const reports = path.join(target, ".qa-reports");
    const foreign = createScopedPendingDir(reports, "somebody", "else");
    const qa = () => runBlackBoxQa({
      targetRoot: target, explicitEnvironment: "local", recordVideo: true, allowExternalRunners: true, writeReports: false, binaryProbe: (name) => (name === "playwright" ? path.join(target, "bin/playwright") : null),
      configOverride: { environment: "local", surfaces: { ui: { url: `http://127.0.0.1:${server.port}`, playwright_spec: "ui.spec.ts" } } },
    });
    try {
      const done = await Promise.all([qa(), qa()]);
      for (const { report } of done) expect(report.findings.find((f) => f.adapter === "playwright")?.artifacts?.map((a) => a.kind)).toContain("playwright-video");
      expect(fs.existsSync(foreign)).toBe(true);
      expect(fs.readdirSync(path.join(reports, "evidence/.pending"))).toEqual(["somebody"]);
    } finally {
      server.stop(true);
    }
  }, SLOW);
});

// --- Limits -----------------------------------------------------------------------------------------------------------

describe("Recordings in the goal's database", () => {
  eachInSandbox();
  const evidenceRoot = (store: GoalStore) => path.join(store.stateDir, "evidence");
  const input = (store: GoalStore, over: Partial<EvidenceReservationInput> = {}): EvidenceReservationInput => {
    const cluster = over.clusterFingerprint ?? CLUSTER;
    return { runId: RUN, goalId: GOAL, groupId: "a", clusterFingerprint: cluster, mode: "on_ui_failure", pendingDir: scopedPendingDirPath(store.stateDir, over.runId ?? RUN, cluster), reserveBytes: 100, maxVideosPerRun: 3, maxTotalBytes: 1_000, ...over };
  };
  const idOf = (store: GoalStore, over?: Partial<EvidenceReservationInput>): string => {
    const reserved = store.reserveEvidenceRecording(input(store, over));
    if (!reserved.allowed) throw new Error(reserved.reason);
    return reserved.recordingId;
  };
  const cluster = (n: number) => String(n).repeat(16);

  test("a cluster is recorded once in a run, whichever group asks, until its recording has failed", () => withStore((store) => {
    const first = idOf(store);
    expect(store.listEvidenceRecordings()).toMatchObject([{ recordingId: first, status: "recording", reservedBytes: 100, pid: process.pid, processStartTime: getProcessStartTime(process.pid), groupId: "a" }]);
    expect(store.reserveEvidenceRecording(input(store, { groupId: "b" }))).toEqual({ allowed: false, reason: "already_captured" });
    idOf(store, { runId: "goal-g-2" });
    expect(store.failEvidenceRecording({ recordingId: first, status: "failed" })).toBe(true);
    const second = idOf(store, { groupId: "b" });
    store.promoteEvidenceRecording({ recordingId: second, artifactPath: "/x", artifactBytes: 7, sha256: "s" });
    expect(store.reserveEvidenceRecording(input(store))).toEqual({ allowed: false, reason: "already_captured" });
    // A finished one stays finished
    expect(store.failEvidenceRecording({ recordingId: second, status: "abandoned" })).toBe(false);
    expect(() => store.promoteEvidenceRecording({ recordingId: second, artifactPath: "/y", artifactBytes: 7, sha256: "s" })).toThrow("not under way");
    expect(store.listEvidenceRecordings({ runId: RUN }).map((r) => [r.status, r.reservedBytes, r.artifactBytes])).toEqual([["failed", 0, 0], ["promoted", 0, 7]]);
  }));

  test("the number and the bytes of a run are limited, and what is under way counts with the room that it has", () => withStore((store) => {
    const [first, second] = [idOf(store, { clusterFingerprint: cluster(1) }), idOf(store, { clusterFingerprint: cluster(2) })];
    expect(store.reserveEvidenceRecording(input(store, { clusterFingerprint: cluster(3), maxVideosPerRun: 2 }))).toEqual({ allowed: false, reason: "video_count_quota" });
    expect(store.reserveEvidenceRecording(input(store, { clusterFingerprint: cluster(3), maxTotalBytes: 299 }))).toEqual({ allowed: false, reason: "bytes_quota" });
    // The real size counts from then on
    store.promoteEvidenceRecording({ recordingId: first, artifactPath: "/x", artifactBytes: 40, sha256: "s" });
    expect(() => store.promoteEvidenceRecording({ recordingId: second, artifactPath: "/y", artifactBytes: 101, sha256: "s" })).toThrow("larger than the room");
    expect(store.reserveEvidenceRecording(input(store, { clusterFingerprint: cluster(3), maxTotalBytes: 239 }))).toEqual({ allowed: false, reason: "bytes_quota" });
    expect(store.reserveEvidenceRecording(input(store, { clusterFingerprint: cluster(3), maxTotalBytes: 240 }))).toMatchObject({ allowed: true });
    expect(() => store.reserveEvidenceRecording(input(store, { clusterFingerprint: cluster(4), reserveBytes: 0 }))).toThrow("needs some room");
  }));

  test("processes that ask at the same time get one recording together", async () => {
    await withStore(() => {}); // The tables are there
    const script = path.join(sandbox, "ask.ts");
    fs.writeFileSync(script, `import { GoalStore } from ${JSON.stringify(path.join(REPO_ROOT, "src/goal/store.ts"))};
const store = new GoalStore(${JSON.stringify(dir)}, ${JSON.stringify(projectId())}, "${GOAL}");
while (Date.now() < Number(process.argv[2])) {}
console.log(JSON.stringify(store.reserveEvidenceRecording({ runId: "${RUN}", goalId: "${GOAL}", clusterFingerprint: "${CLUSTER}", mode: "on_ui_failure", pendingDir: "/x", reserveBytes: 1, maxVideosPerRun: 9, maxTotalBytes: 9 })));
`);
    const at = String(Date.now() + 1_500);
    const said = await Promise.all(Array.from({ length: 5 }, async () => {
      const proc = Bun.spawn([process.execPath, script, at], { env: process.env, stdout: "pipe", stderr: "inherit" });
      return JSON.parse(await new Response(proc.stdout).text()) as { allowed: boolean; reason?: string };
    }));
    expect(said.filter((s) => s.allowed)).toHaveLength(1);
    expect(said.filter((s) => !s.allowed).every((s) => s.reason === "already_captured")).toBe(true);
  }, SLOW);

  test("after a crash the recordings of dead processes are given up, and those of living ones are not touched", () => withStore((store) => {
    const folder = (n: number) => createScopedPendingDir(store.stateDir, RUN, cluster(n));
    const dead = idOf(store, { clusterFingerprint: cluster(1), pid: 999_001, processStartTime: "then" });
    const live = idOf(store, { clusterFingerprint: cluster(2), pid: 999_002, processStartTime: "then" });
    const folders = [folder(1), folder(2)];
    const orphan = createScopedPendingDir(store.stateDir, RUN, "nobody");
    const asked: unknown[] = [];
    const isProcessAlive = (pid: number, start: string | null) => {
      asked.push([pid, start]);
      return pid === 999_002;
    };
    expect(reconcileStaleRecordings({ store, evidenceRootAbs: evidenceRoot(store), isProcessAlive })).toEqual({ promoted: [], abandoned: [dead] });
    expect(asked).toEqual([[999_001, "then"], [999_002, "then"]]);
    expect([...folders, orphan].map((f) => fs.existsSync(f))).toEqual([false, true, false]);
    expect(store.listEvidenceRecordings().map((r) => [r.recordingId, r.status, r.reservedBytes])).toEqual([[dead, "abandoned", 0], [live, "recording", 100]]);
    idOf(store, { clusterFingerprint: cluster(1) }); // Its cluster can be recorded again
    // By itself it knows this process, and that a number was given to another one since
    const reused = idOf(store, { clusterFingerprint: cluster(3), processStartTime: "Mon Jan  1 00:00:00 2001" });
    expect(reconcileStaleRecordings({ store, evidenceRootAbs: evidenceRoot(store), runId: RUN }).abandoned.sort()).toEqual([live, reused].sort());
    expect(store.listEvidenceRecordings({ status: "recording" })).toMatchObject([{ clusterFingerprint: cluster(1) }]);
  }));

  test("a crash right after the file was moved is a finished recording, and only with exactly that file", () => withStore((store) => {
    const root = ensureSelfGitignoredEvidenceDir(store.stateDir);
    fs.mkdirSync(path.join(root, RUN));
    const bytes = Buffer.from("video");
    const noted = (n: number, artifactPath: string) => {
      const recordingId = idOf(store, { clusterFingerprint: cluster(n), pid: 999_001, maxVideosPerRun: 9 });
      createScopedPendingDir(store.stateDir, RUN, cluster(n));
      store.noteEvidenceArtifact({ recordingId, artifactPath, artifactBytes: bytes.length, sha256: sha256Of(bytes) });
      return recordingId;
    };
    const at = (name: string) => path.join(root, RUN, name);
    const moved = noted(1, at("1.webm"));
    fs.writeFileSync(at("1.webm"), bytes);
    noted(2, at("2.webm")); // Never moved
    noted(3, at("3.webm"));
    fs.writeFileSync(at("3.webm"), "vide0"); // Another one of the same size
    noted(4, path.join(sandbox, "4.webm")); // Outside
    fs.writeFileSync(path.join(sandbox, "4.webm"), bytes);
    noted(5, at("5.webm"));
    fs.symlinkSync(path.join(sandbox, "4.webm"), at("5.webm"));

    const done = reconcileStaleRecordings({ store, evidenceRootAbs: root, isProcessAlive: () => false });
    expect([done.promoted, done.abandoned.length]).toEqual([[moved], 4]);
    expect(store.listEvidenceRecordings({ status: "promoted" })).toMatchObject([{ recordingId: moved, artifactPath: at("1.webm"), artifactBytes: 5, reservedBytes: 0 }]);
    expect(store.reserveEvidenceRecording(input(store, { clusterFingerprint: cluster(1) }))).toEqual({ allowed: false, reason: "already_captured" });
    expect(fs.existsSync(path.join(root, ".pending", RUN))).toBe(false);
    expect(fs.existsSync(path.join(sandbox, "4.webm"))).toBe(true);
  }));

  test("a row that names a folder of somebody else deletes nothing", () => withStore((store) => {
    const mine = path.join(sandbox, "mine");
    fs.mkdirSync(mine);
    const recordingId = idOf(store, { pid: 999_001, pendingDir: mine });
    expect(reconcileStaleRecordings({ store, evidenceRootAbs: evidenceRoot(store), isProcessAlive: () => false }).abandoned).toEqual([recordingId]);
    expect(fs.existsSync(mine)).toBe(true);
  }));

  test("concurrent reconcilers claim DB ownership before deleting so a retry's live directory is never wiped", () => withStore((store) => {
    const root = evidenceRoot(store);
    const sharedDir = createScopedPendingDir(store.stateDir, RUN, "shared-cluster");
    fs.writeFileSync(path.join(sharedDir, "live.webm"), "retry-bytes");
    const staleId = idOf(store, { pid: 999_002, pendingDir: sharedDir });
    // Simulate reconciler A abandoning staleId AND a retry reusing/holding sharedDir before reconciler B finishes its loop
    const staleRow = store.listEvidenceRecordings({ status: "recording" })[0]!;
    expect(store.failEvidenceRecording({ recordingId: staleId, status: "abandoned" })).toBe(true);
    const retryId = idOf(store, { pid: process.pid, pendingDir: sharedDir });
    // If reconciler B still held staleRow and called failEvidenceRecording first, it loses ownership and leaves sharedDir untouched!
    expect(store.failEvidenceRecording({ recordingId: staleRow.recordingId, status: "abandoned" })).toBe(false);
    expect(reconcileStaleRecordings({ store, evidenceRootAbs: root, isProcessAlive: (pid) => pid === process.pid })).toEqual({ promoted: [], abandoned: [] });
    expect(fs.readFileSync(path.join(sharedDir, "live.webm"), "utf8")).toBe("retry-bytes");
    expect(store.listEvidenceRecordings({ status: "recording" })).toMatchObject([{ recordingId: retryId }]);
  }));
});

// --- What can be recorded ---------------------------------------------------------------------------------------------

describe("What can be recorded", () => {
  test("only tools that are known to record", () => {
    const runnerOf = (line: string) => recordableCheck(line.split(" "))?.runner ?? null;
    for (const line of ["playwright test", "npx --no-install playwright test e2e", "bunx playwright test", "bun x playwright test", "pnpm exec playwright test", "yarn playwright test", "node node_modules/@playwright/test/cli.js test", "./node_modules/.bin/playwright test a.spec.ts"]) {
      expect([line, runnerOf(line)]).toEqual([line, "playwright"]);
    }
    for (const line of ["black-box-qa run --ui-url x", "bun skills/standalone/black-box-qa/scripts/qa.js run", "sdd qa run", "bun src/cli.ts qa run --root ."]) expect([line, runnerOf(line)]).toEqual([line, "black-box-qa"]);
    for (const line of [
      "bun check.ts playwright test", "bash -c playwright", "playwright codegen", "bun test playwright", "my-playwright test", "node -e playwright test",
      "constructor playwright test", "black-box-qa detect", "sdd goal run", "qa run",
      "./scripts/playwright test", "scripts/black-box-qa run", "./scripts/sdd qa run", "bun run playwright test", "yarn run playwright test",
    ]) {
      expect([line, runnerOf(line)]).toEqual([line, null]);
    }
    expect(recordableCheck([])).toBeNull();
  });

  test("only what runs on this computer", () => {
    const harness = { start_argv: ["bun", "s.ts"], readiness_tcp_port: true };
    const isLocal = (over: Partial<VerificationBinding>, env = {}) => isDisposableTarget({ argv: ["playwright", "test"], ...over }, env);
    expect(isLocal({ service_harness: harness })).toBe(true);
    expect(isLocal({ env_values: { BASE_URL: "http://127.0.0.1:3000/x" } })).toBe(true);
    expect(isLocal({ argv: ["qa", "run", "--ui-url=http://localhost:${PORT}"] })).toBe(true);
    expect(isLocal({ allow_env: ["BASE_URL"] }, { BASE_URL: "http://[::1]:3000" })).toBe(true);
    expect(isLocal({})).toBe(false); // Nobody knows
    const others: Array<Partial<VerificationBinding>> = [
      { env_values: { BASE_URL: "https://staging.example.com" } }, { env_values: { A: "http://127.0.0.1:1", B: "https://example.com" } }, { env_values: { BASE_URL: "http://localhost@example.com/" } },
      { env_values: { BASE_URL: "http://localhost.example.com" } }, { argv: ["qa", "run", "--ui-url", "http://127.0.0.1:1", "--env", "staging"] },
      { argv: ["qa", "run", "--ui-url", "http://127.0.0.1:1", "--allow-non-local"] },
      { argv: ["qa", "run", "--ui-url", "http://127.0.0.1:1", "--allow-non-local= true"] },
      { argv: ["qa", "run", "--ui-url", "http://127.0.0.1:1", "--allow-non-local", "yes"] },
    ];
    for (const other of others) expect([other, isLocal(other), isLocal({ ...other, service_harness: harness })]).toEqual([other, false, false]);
    expect(isLocal({ service_harness: harness, allow_env: ["BASE_URL"] }, { BASE_URL: "https://example.com" })).toBe(false);
    expect(isLocal({ service_harness: harness, allow_env: [" BASE_URL "] }, { BASE_URL: "https://staging.example.com" })).toBe(false);
  });
});

// --- Two passes -------------------------------------------------------------------------------------------------------

const pwLog = () => path.join(sandbox, "pw.log");
const outcome = (id: string, kind: GoalOutcomeIntent["verification_kind"] = "qa_browser"): GoalOutcomeIntent => ({ id, description: `${id} is seen`, verification_kind: kind, min_tests_executed: 1 });
const binding = (over: Partial<VerificationBinding> = {}): Omit<VerificationBinding, "outcome_id"> & { outcome_id: string } => ({
  outcome_id: "OUT-A", verification_kind: "qa_browser", argv: [process.execPath, RUNNER, "test"], min_tests_executed: 1, reporter: { kind: "json-summary", output_path: "report.json" },
  pinned_checkers: pinCheckerBlobs(dir, [RUNNER]), env_values: { BASE_URL: "http://127.0.0.1:9", PW_LOG: pwLog() }, ...over,
});

describe("The second pass that records", () => {
  eachInSandbox();
  /** Verifies HEAD, as the coordinator does it. */
  const verify = (bindings: VerificationBinding[], over: Partial<VerifyCandidateOptions> = {}) => {
    initGoalScaffold(dir, { id: GOAL, title: "T", goal: "G", outcomes: bindings.map((b) => outcome(b.outcome_id, b.verification_kind)) });
    saveVerificationPlan(dir, GOAL, bindings);
    const { spec, specSha, verificationPlan, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    fs.rmSync(path.join(dir, ".sdd/goals", GOAL), { recursive: true });
    return withStore(async (store) => {
      const result = await verifyCandidateOutcomes({
        rootDir: dir, store, spec, specSha, plan: verificationPlan!, verificationPlanSha: verificationPlanSha!, planRevision: 1, runId: RUN, candidateSha: git(["rev-parse", "HEAD"]), onEvent: (msg) => events.push(msg), ...over,
      });
      return { ...result, rows: store.listEvidenceRecordings(), evidence: result.proofs.map((p) => p.details.evidence as Record<string, unknown> | undefined), stateDir: store.stateDir, saved: store.listProofsForTree(result.treeSha, verificationPlanSha!) };
    });
  };

  test("a failure is run once more, and its recording is kept where nobody commits it", async () => {
    const { status, proofs, evidence, rows, stateDir, saved } = await verify([binding()], { recordEvidence: "on_ui_failure" });
    expect([status, linesOf(pwLog())]).toEqual(["FAILED", ["plain", "recorded"]]);
    const fingerprint = fingerprintRootCause({ stderr: "Expected: 20\nReceived: 0\n" }).fingerprint;
    const file = String(evidence[0]!.artifactPath);
    expect(evidence[0]).toEqual({
      captured: true, recordingId: rows[0].recordingId, clusterFingerprint: fingerprint, runner: "playwright", kind: "video", artifactPath: path.join(stateDir, "evidence", RUN, `${fingerprint}-${rows[0].recordingId.slice(0, 8)}.webm`),
      bytes: 10, sha256: sha256Of(Buffer.from("video of 0")), failedAgain: true, disclaimer: EVIDENCE_PRIVACY_DISCLAIMER,
    });
    expect(fs.readFileSync(file, "utf8")).toBe("video of 0");
    expect(rows).toMatchObject([{ status: "promoted", artifactPath: file, artifactBytes: 10, reservedBytes: 0, clusterFingerprint: fingerprint }]);
    expect(saved[0].details).toEqual(proofs[0].details);
    expect(fs.readFileSync(path.join(path.dirname(file), "PRIVACY.txt"), "utf8")).toContain(EVIDENCE_PRIVACY_DISCLAIMER);
    expect(fs.readFileSync(path.join(stateDir, "evidence/.gitignore"), "utf8")).toContain("*");
    expect(fs.readdirSync(path.join(stateDir, "evidence/.pending"))).toEqual([]);
    expect(events.join("\n")).toContain(EVIDENCE_PRIVACY_DISCLAIMER);

    // The same failure on another candidate
    write("notes.md", "x");
    commitAll("another candidate");
    const again = await verify([binding()], { recordEvidence: "on_ui_failure" });
    expect(again.evidence[0]).toEqual({ captured: false, clusterFingerprint: fingerprint, reason: "already_captured" });
    expect([again.status, again.rows.length, linesOf(pwLog())]).toEqual(["FAILED", 1, ["plain", "recorded", "plain"]]);
  }, SLOW);

  test("the first verdict stands, also when the second pass passes", async () => {
    const env_values = { ...binding().env_values, SECOND_PASSES: "1" };
    const { status, proofs, evidence, saved } = await verify([binding({ env_values })], { recordEvidence: "on_ui_failure" });
    expect(evidence[0]).toMatchObject({ captured: true, failedAgain: false });
    expect([status, proofs[0].verdict, proofs[0].testsFailed, proofs[0].summary, saved[0].verdict]).toEqual(["FAILED", "FAIL", 1, "Command exited with code 1. 1 test(s) failed.", "FAIL"]);
    expect(linesOf(pwLog())).toEqual(["plain", "recorded"]);
  }, SLOW);

  test("nothing is run twice when it passes, when nobody asked, and before the failure goes to a person", async () => {
    const quiet = async (over: Partial<VerifyCandidateOptions>, status: "FAILED" | "VERIFIED" = "FAILED") => {
      fs.rmSync(pwLog(), { force: true });
      const done = await verify([binding()], over);
      expect(done.status).toBe(status);
      expect(linesOf(pwLog())).toEqual(["plain"]);
      expect(done.rows).toEqual([]);
      expect(done.evidence).toEqual([undefined]);
      expect(fs.existsSync(path.join(done.stateDir, "evidence"))).toBe(false);
    };
    await quiet({});
    await quiet({ recordEvidence: "off", isEscalation: true });
    await quiet({ recordEvidence: "on_escalation" });
    await quiet({ recordEvidence: "on_escalation", isEscalation: (id) => id !== "OUT-A" });
    write("src/a.ts", source(20));
    commitAll("done");
    await quiet({ recordEvidence: "on_ui_failure", isEscalation: true }, "VERIFIED");
  }, SLOW);

  test("neither another kind of check, nor another tool, nor another computer", async () => {
    const other = (over: Partial<VerificationBinding>) => verify([binding(over)], { recordEvidence: "on_ui_failure" });
    expect((await other({ verification_kind: "test" })).evidence).toEqual([undefined]);
    write("check.ts", PLAYWRIGHT);
    commitAll("a check of the project's own");
    expect((await other({ argv: [process.execPath, "check.ts", "playwright", "test"], pinned_checkers: pinCheckerBlobs(dir, ["check.ts"]) })).evidence[0]).toMatchObject({ captured: false, reason: "unsupported_runner" });
    const far = await other({ env_values: { ...binding().env_values, BASE_URL: "https://staging.example.com" } });
    expect(far.evidence[0]).toMatchObject({ captured: false, reason: "target_not_local" });
    expect([far.status, far.rows, linesOf(pwLog())]).toEqual(["FAILED", [], ["plain", "plain", "plain"]]);
  }, SLOW);

  test("the service of a check runs next to the recording too, and two groups with the same failure have one recording", async () => {
    write("server.ts", `Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response("ok") });\n`);
    commitAll("server");
    const service_harness = { start_argv: [process.execPath, "server.ts"], readiness_url: "http://127.0.0.1:${PORT}/" };
    const { evidence, rows, stateDir } = await verify([binding({ service_harness, env_values: { PW_LOG: pwLog() } }), binding({ outcome_id: "OUT-B" })], { recordEvidence: "on_escalation", isEscalation: true });
    expect(evidence).toMatchObject([{ captured: true }, { captured: false, reason: "already_captured" }]);
    expect(rows).toMatchObject([{ status: "promoted", mode: "on_escalation" }]);
    expect(fs.readdirSync(path.join(stateDir, "logs")).filter((f) => f.startsWith("service-")).length).toBe(2);
  }, SLOW);

  test("Pass 1 rejects plan-supplied --record-video before executing, even with --record-evidence off", async () => {
    const { status, proofs } = await verify([binding({ argv: [process.execPath, RUNNER, "test", "--record-video", "--env", "local"] })], { recordEvidence: "off" });
    expect(status).toBe("FAILED");
    expect(proofs[0].summary).toContain("cannot self-authorize recording flag");
    expect(linesOf(pwLog())).toEqual([]);
  }, SLOW);

  test("rejects plan-supplied recording flags, refuses synthesizing --env=local for black-box-qa, and blocks symlink output roots", async () => {
    expect(findPlanRecordingFlag(["black-box-qa", "run", "--record-video", "--env", "local"])).toBe("--record-video");
    expect(findPlanRecordingFlag(["black-box-qa", "run", "--record-trace= true"])).toBe("--record-trace= true");
    expect(findPlanRecordingFlag(["playwright", "test", "--trace=retain-on-failure"])).toBe("--trace=retain-on-failure");
    expect(findPlanRecordingFlag(["playwright", "test", "--trace=off", "--record-video=false"])).toBeNull();

    // P0 #3: black-box-qa without explicit --env local|disposable must NOT synthesize --env=local (which could enable --allow-mutations!)
    await withStore(async (store) => {
      let ran = false;
      const res = await captureFailureEvidence({
        store, runId: RUN, goalId: GOAL, groupId: null, mode: "on_ui_failure",
        binding: { outcome_id: "OUT-A", verification_kind: "qa_browser", argv: ["black-box-qa", "run", "--ui-url", "http://127.0.0.1:9", "--allow-mutations"] },
        clusterFingerprint: "deadbeef12345678", cwd: dir,
        run: async () => {
          ran = true;
          return { ok: false, exitCode: 1, stdout: "", stderr: "", durationMs: 1, timedOut: false, missingBinary: false, envKeysUsed: [] };
        },
      });
      expect(ran).toBe(false);
      expect(res).toMatchObject({ captured: false, reason: expect.stringContaining("--env local") });
    });

    // P0 #5: replacing recording outputDir with a symlink during execution is rejected
    await withStore(async (store) => {
      const outside = path.join(sandbox, "outside-secret");
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, "leak.webm"), "secret video");
      const res = await captureFailureEvidence({
        store, runId: RUN, goalId: GOAL, groupId: null, mode: "on_ui_failure",
        binding: { outcome_id: "OUT-A", verification_kind: "qa_browser", argv: ["playwright", "test"], env_values: { BASE_URL: "http://127.0.0.1:9" } },
        clusterFingerprint: "cafebabe12345678", cwd: dir,
        run: async (argv) => {
          const outArg = argv.find((a) => a.startsWith("--output="))!;
          const outDir = outArg.slice("--output=".length);
          fs.rmSync(outDir, { recursive: true, force: true });
          fs.symlinkSync(outside, outDir);
          return { ok: false, exitCode: 1, stdout: "", stderr: "", durationMs: 1, timedOut: false, missingBinary: false, envKeysUsed: [] };
        },
      });
      expect(res).toMatchObject({ captured: false, reason: expect.stringContaining("capture_failed") });
    });
  });

  test("a recording that breaks is a note in the details, and its room is free again", async () => {
    // Its settings are outside of the checkout
    const { status, evidence, rows, stateDir } = await verify([binding({ argv: [process.execPath, RUNNER, "test", "--config=../outside.ts"] })], { recordEvidence: "on_ui_failure" });
    expect(status).toBe("FAILED");
    expect(evidence[0]).toMatchObject({ captured: false, reason: expect.stringContaining("capture_failed") });
    expect(rows).toMatchObject([{ status: "failed", reservedBytes: 0 }]);
    expect(fs.readdirSync(path.join(stateDir, "evidence/.pending"))).toEqual([]);
  }, SLOW);
});

// --- A goal -----------------------------------------------------------------------------------------------------------

const GIB = 1024 ** 3;
const HOST: HostCapacitySnapshot = {
  platform: "darwin", enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 1, totalMemoryBytes: 64 * GIB, availableMemoryBytes: 48 * GIB, memoryPressure: "normal", freeDiskBytes: 200 * GIB, sampledAt: NOW,
};
type Handler = (brief: WorkerBrief) => WorkerResult | void;
const pass: WorkerResult = { ok: true, summary: "PASS", durationMs: 1, issues: [] };
const run = (handler: Handler = () => { throw new Error("An agent was started"); }, over: Partial<RunGoalOptions> = {}) =>
  runGoal({ rootDir: dir, goalId: GOAL, mockHandler: (brief) => handler(brief) ?? pass, onEvent: (msg) => events.push(msg), governor: new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => HOST }), ...over });
const needs = (from: string, reason: GoalGroupDependency["reason"] = "artifact"): GoalGroupDependency => ({ from, reason, ref: "report" });
const group = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "a", title: "Part a", engine: "direct-fix", objective: "Make a 20", output_paths: ["src/a.ts"], outcome_ids: ["OUT-A"], ...over });
const scanLog = () => path.join(sandbox, "scan.log");
const scan = (): GoalGroupSpec => ({
  id: "scan", title: "Scan", engine: "code-node", objective: "Say what is there", outcome_ids: [],
  code_node: { argv: [process.execPath, "scripts/scan.ts"], pinned_files: pinCheckerBlobs(dir, ["scripts/scan.ts"]), env_values: { SCAN_LOG: scanLog() } },
});
/** A committed goal. With groups, a person has approved its plan. */
async function goal(groups: GoalGroupSpec[] | null, policy: Record<string, unknown> = {}, delivery_mode: GoalExecutionPlan["delivery_mode"] = "local_handoff"): Promise<void> {
  initGoalScaffold(dir, { id: GOAL, title: "Part", goal: "a is 20", outcomes: [outcome("OUT-A")] });
  const file = path.join(dir, ".sdd/goals", GOAL, "goal.yaml");
  fs.writeFileSync(file, Bun.YAML.stringify({ ...(Bun.YAML.parse(fs.readFileSync(file, "utf8")) as object), policy: { max_task_repairs: 1, ...policy } }, null, 2));
  saveVerificationPlan(dir, GOAL, [binding()]);
  if (groups) {
    const { spec, specSha, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    saveExecutionPlan(dir, GOAL, { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha!, delivery_mode, groups }, spec, specSha, verificationPlanSha!);
  }
  commitAll("goal");
  if (delivery_mode === "mode_a_prs") {
    const origin = path.join(sandbox, "origin.git");
    git(["clone", "-q", "--bare", dir, origin]);
    git(["remote", "add", "origin", origin]);
    git(["fetch", "-q", "origin"]);
  }
  if (!groups) return;
  expect((await run()).run.status).toBe("PLAN_GATE");
  await approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });
  fs.rmSync(pwLog(), { force: true }); // The checks were tried on the base
}
let builds = 0;
const builds20: Handler = (brief) => {
  if (brief.role === "implementer") write("src/a.ts", source(20, ` // ${++builds}`), brief.cwd);
};
const buildsWrong: Handler = (brief) => {
  if (brief.role === "implementer") write("src/a.ts", source(1, ` // ${++builds}`), brief.cwd);
};
const recordings = () => withStore((store) => store.listEvidenceRecordings());

describe("Who may ask for a recording", () => {
  scenario("the goal's files cannot, and the operator gets one only when it is about to go to a person", async () => {
    await goal([group()], { record_evidence: "on_ui_failure", recordEvidence: "on_ui_failure" });
    expect((await run(buildsWrong)).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "repair-gave-up", repairsUsed: 1 });
    expect(linesOf(pwLog())).toEqual(["plain", "plain"]);
    expect(await recordings()).toEqual([]);

    fs.rmSync(pwLog());
    const { proofs, run: halted } = await run(buildsWrong, { recordEvidence: "on_escalation" });
    expect(halted.problemCode).toBe("repair-gave-up");
    expect(proofs[0]).toMatchObject({ verdict: "FAIL", details: { evidence: { captured: true } } });
    expect(await recordings()).toMatchObject([{ status: "promoted", mode: "on_escalation", goalId: GOAL, runId: halted.runId }]);
  });

  scenario("before the last repair nothing is recorded for `on_escalation`", async () => {
    await goal([group()]);
    await run(buildsWrong, { recordEvidence: "on_escalation" });
    expect(linesOf(pwLog())).toEqual(["plain", "plain", "recorded"]);
  });

  test("--record-evidence and --stop-at take exactly what they know", () => {
    expect(readGoalFlags({ "record-evidence": "on_escalation", "stop-at": "07:05" })).toMatchObject({ recordEvidence: "on_escalation", stopAt: "07:05" });
    expect(readGoalFlags({})).toMatchObject({ recordEvidence: undefined, stopAt: undefined });
    for (const raw of ["on", "ON_ESCALATION", "true"]) expect(findFlagProblems("goal", { "record-evidence": raw })).toEqual([expect.stringContaining("off | on_ui_failure | on_escalation | always")]);
    for (const raw of ["7:00", "24:00", "07:60", "0700", "07:00:00", "-1:00", "07:00 am", "tomorrow"]) expect([raw, findFlagProblems("goal", { "stop-at": raw }).length]).toEqual([raw, 1]);
    for (const raw of ["00:00", "09:59", "19:00", "23:59"]) expect([raw, findFlagProblems("goal", { "stop-at": raw })]).toEqual([raw, []]);
    expect(findFlagProblems("goal", { "stop-at": true })).toEqual(["Option '--stop-at' needs a value."]);
  });
});

// --- Whose commit it is -----------------------------------------------------------------------------------------------

describe("What a person commits next to a direct fix that is built in the goal's own folder", () => {
  /** A person works in the goal's folder while the builder does, and then the money is gone. */
  const interrupted = (commit: boolean): Handler => (brief) => {
    if (brief.role !== "implementer") return;
    if (commit) {
      const folder = path.join(sandbox, "state/worktrees", fs.readdirSync(path.join(sandbox, "state/worktrees")).find((name) => name.startsWith("goal-g-"))!);
      write("by-hand.md", "x\n", folder);
      commitAll("by hand", folder);
    }
    return { ok: false, summary: "no money left", stoppedAtLimit: true, durationMs: 1 };
  };
  const saved = () => withStore((store) => {
    const { runId, planRevision } = store.getRun(GOAL)!;
    return store.getGroup(runId, planRevision, "a")!;
  });

  scenario("is never taken for a commit of the group, so the scan before it runs again", async () => {
    await goal([scan(), group({ depends_on: [needs("scan")] })]);
    await run(interrupted(true));
    expect(linesOf(scanLog())).toHaveLength(1);
    const { baseSha, headSha, ...row } = await saved();
    const between = git(["rev-list", `${baseSha}..${headSha}`]).split("\n");
    const byHand = git(["log", "--format=%H", "--fixed-strings", "--grep=by hand", "goal/g"]);
    expect(between).toContain(byHand); // It is before the head that was saved
    expect(ownCommitsOf(row)).not.toContain(byHand);

    await run(interrupted(false));
    expect(linesOf(scanLog())).toHaveLength(2);
    await run(interrupted(false)); // Nothing is new
    expect(linesOf(scanLog())).toHaveLength(2);
  });

  scenario("while its own checkpoints, edits and merges change nothing for the scan", async () => {
    await goal([scan(), group({ depends_on: [needs("scan")] }), group({ id: "b", output_paths: ["src/b.ts"], outcome_ids: [], depends_on: [needs("a", "mutex")] })]);
    const onlyA: Handler = (brief) => (brief.outputPaths?.includes("src/b.ts") && brief.role === "implementer" ? { ok: false, summary: "no money left", stoppedAtLimit: true, durationMs: 1 } : builds20(brief));
    await run(onlyA);
    const { baseSha, headSha, status, ...row } = await saved();
    expect(status).toBe("completed");
    const made = git(["rev-list", `${baseSha}..${headSha}`]).split("\n");
    expect(git(["rev-list", "--merges", `${baseSha}..${headSha}`])).not.toBe("");
    expect([...ownCommitsOf(row)].sort()).toEqual(made.sort());
    await run(onlyA);
    expect(linesOf(scanLog())).toHaveLength(1);
    expect(events.some((e) => e.includes("Reused completed group 'scan'"))).toBe(true);
  });
});

// --- Plans ------------------------------------------------------------------------------------------------------------

describe("Mode A: an artifact that was made on code that its reader does not get", () => {
  eachInSandbox();
  const artifact = (id: string, ...depends_on: GoalGroupDependency[]): GoalGroupSpec => ({ id, title: id, engine: "code-node", objective: id, outcome_ids: [], code_node: { argv: ["true"] }, depends_on });
  const code = (id: string, ...depends_on: GoalGroupDependency[]): GoalGroupSpec => group({ id, output_paths: [`src/${id}.ts`], depends_on });
  const warnings = (groups: GoalGroupSpec[], delivery_mode: GoalExecutionPlan["delivery_mode"] = "mode_a_prs") => findModeATransitiveArtifactWarnings({ delivery_mode, groups });

  test("is a warning, and only when nothing brings the code", () => {
    const [found, ...more] = warnings([code("a"), artifact("p", needs("a")), code("c", needs("p"))]);
    expect(more).toEqual([]);
    for (const said of ["'c'", "'p'", "'a'", "depends_on"]) expect(found).toContain(said);
    expect(warnings([code("a"), artifact("p", needs("a")), artifact("q", needs("p")), code("c", needs("q"))])).toHaveLength(1);
    const fine: GoalGroupSpec[][] = [
      [code("a"), artifact("p", needs("a")), code("c", needs("p"), needs("a"))],
      [code("a"), code("b", needs("a")), artifact("p", needs("a")), code("c", needs("p"), needs("b"))],
      [code("a"), artifact("p", needs("a", "mutex")), code("c", needs("p"))], // It is merged by then
      [artifact("p"), code("c", needs("p"))],
      [code("a"), artifact("p", needs("a"))],
    ];
    for (const groups of fine) expect(warnings(groups)).toEqual([]);
    expect(warnings([code("a"), artifact("p", needs("a")), code("c", needs("p"))], "local_handoff")).toEqual([]);
  });

  test("is shown with the drafted plan, which stays valid", () => {
    initGoalScaffold(dir, { id: GOAL, title: "T", goal: "G", outcomes: [outcome("OUT-A")] });
    const { verificationPlan, verificationPlanSha } = { ...saveVerificationPlan(dir, GOAL, [binding()]), ...loadGoalBundle(dir, GOAL) };
    const { spec, specSha } = loadGoalBundle(dir, GOAL);
    const groups = [code("a"), artifact("p", needs("a")), code("c", needs("p"))].map(({ depends_on, ...g }) => ({ ...g, ...(depends_on?.length ? { depends_on } : {}) }));
    const { plan } = saveExecutionPlan(dir, GOAL, { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha!, delivery_mode: "mode_a_prs", groups }, spec, specSha, verificationPlanSha!);
    const show = (executionPlan: GoalExecutionPlan) => formatDraftedPlan(GOAL, { executionPlan, verificationPlan: verificationPlan!, checkers: [], paths: { draftsDir: "drafts" } as never }, []);
    expect(show(plan)).toContain("Warnings:\n  - Group 'c' gets the artifact of 'p'");
    expect(show({ ...plan, groups: plan.groups.slice(0, 2) })).not.toContain("Warnings:");
  });
});

// --- The dossier ------------------------------------------------------------------------------------------------------

describe("What the dossier says about the layer and about the gaps", () => {
  eachInSandbox();
  test("the layer follows from the code, and else from the category", () => {
    const layers: Array<[string, RootCauseInput]> = [
      ["harness", { problemCode: "environment", summary: "x" }], ["harness", { problemCode: "vendor-limit" }], ["harness", { stderr: "spawn psql ENOENT" }], ["harness", { problemCode: "outcome-failed", stderr: "no space left on device" }],
      ["loop", { problemCode: "repair-gave-up", summary: "Failed outcome(s): OUT-A" }], ["loop", { problemCode: "review-blocked", summary: "x" }], ["loop", { problemCode: "stalled" }],
      ["graph", { problemCode: "input-drift" }], ["graph", { problemCode: "tasks-collided" }], ["graph", { problemCode: "out-of-scope", summary: "cumulativeDiffBudget exceeded" }],
      ["state", { problemCode: "check-failed", summary: "The artifact of group 'scan' cannot be used: it is gone." }], ["state", { problemCode: "merge-refused", summary: "The branch moved" }], ["state", { problemCode: "PR_HEAD_DIVERGED" }],
      ["verification", { problemCode: "outcome-failed", summary: "x" }], ["verification", { stderr: "Expected: 1\nReceived: 2" }], ["verification", { problemCode: "outcome-inconclusive" }],
      ["verification", { summary: "Structured reporter artifact missing at 'report.json'." }], ["verification", { problemCode: "check-failed", summary: "A leftover TODO" }],
    ];
    for (const [layer, input] of layers) expect([input, fingerprintRootCause(input).failureLayer]).toEqual([input, layer as never]);
  });

  test("what passed, what is left, and what nobody has looked at", async () => {
    const ids = ["OUT-A", "OUT-B", "OUT-C", "OUT-D", "OUT-E"];
    initGoalScaffold(dir, { id: GOAL, title: "T", goal: "G", outcomes: [...ids.map((id) => outcome(id)), { id: "OUT-LOOK", description: "It looks good", verification_kind: "human_signoff" }] });
    const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, [...ids.map((outcome_id) => binding({ outcome_id })), { outcome_id: "OUT-LOOK", verification_kind: "human_signoff" }]);
    const sha = (digit: string) => digit.repeat(40);
    const record: GoalRunRecord = {
      goalId: GOAL, runId: RUN, specSha: "spec", verificationPlanSha, planRevision: 1, baseBranch: "main", baseSha: sha("0"), candidateSha: sha("a"), candidateTreeSha: "tree", verifiedBaseSha: null, initiativeId: "goal-g", worktreeDir: null, branchName: null,
      status: "WAITING_FOR_HUMAN", repairsUsed: 2, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: null, problemCode: "repair-gave-up", problemDetail: "Failed outcome(s): OUT-B.", createdAt: NOW, updatedAt: NOW,
    };
    const proof = (outcomeId: string, verdict: OutcomeProofRecord["verdict"], treeSha = "tree"): OutcomeProofRecord => ({
      proofKey: outcomeId, outcomeId, candidateSha: sha("b"), treeSha, checkerBlobsSha: "c", verificationPlanSha, allowlistedEnvDigest: "e", verdict, testsExecuted: 1, testsPassed: 0, testsFailed: 1, testsSkipped: 0, metricValue: null, reusedFromCache: false,
      summary: verdict, details: {}, verifiedAt: NOW,
    });
    await withStore((store) => {
      store.upsertRun(record);
      store.upsertGroup({ runId: RUN, planRevision: 1, groupId: "a", groupHash: "h", engine: "direct-fix", initiativeId: "i", status: "completed", baseSha: sha("0"), headSha: sha("1"), treeSha: null, repairsUsed: 1 });
      for (const p of [proof("OUT-A", "PASS"), proof("OUT-B", "FAIL"), proof("OUT-C", "INCONCLUSIVE"), proof("OUT-D", "PASS", "older")]) store.saveProof(p);
    });
    const made = buildEscalationDossier({ rootDir: dir, projectId: projectId(), goalId: GOAL });
    const gaps = ["OUT-C: INCONCLUSIVE", "OUT-D: NOT_RUN on the files as they are now (PASS at bbbbbbbb before)", "OUT-E: NOT_RUN", "OUT-LOOK: human_signoff, a person has to look at it"];
    expect(made).toMatchObject({ passedOutcomes: ["OUT-A"], remainingOutcomes: ["OUT-B", "OUT-C", "OUT-D", "OUT-E", "OUT-LOOK"], unverifiedGaps: gaps, priorAttempts: 3 });
    const text = renderEscalationDossier(made);
    for (const said of ["passed: OUT-A", "remaining: OUT-B, OUT-C", "neither passed nor failed", ...gaps, "prior attempts: 3", "layer: verification"]) expect(text).toContain(said);

    fs.rmSync(path.join(dir, ".sdd/goals", GOAL), { recursive: true }); // Then what was checked is all there is to go by
    expect(buildEscalationDossier({ rootDir: dir, projectId: projectId(), goalId: GOAL })).toMatchObject({ passedOutcomes: ["OUT-A"], remainingOutcomes: ["OUT-B", "OUT-C", "OUT-D"] });
  });
});

// --- Stopping ---------------------------------------------------------------------------------------------------------

describe("Stopping a run without killing it", () => {
  const stopFile = () => withStore((store) => path.join(store.stateDir, "STOP"));
  /** Local times, as an operator means them. */
  const at = (day: number, hours: number, minutes = 0) => new Date(2026, 11, day, hours, minutes);

  describe("by itself", () => {
    eachInSandbox();
    test("the time is the next one by the clock of this computer", () => {
      expect(nextStopTime("07:00", at(1, 23))).toEqual(at(2, 7));
      expect(nextStopTime("23:30", at(1, 23))).toEqual(at(1, 23, 30));
      expect(nextStopTime("23:00", at(1, 23))).toEqual(at(2, 23));
      expect(nextStopTime("00:00", at(31, 12))).toEqual(new Date(2027, 0, 1));
      expect(() => nextStopTime("7:00", at(1, 1))).toThrow("HH:MM");

      let time = at(1, 23);
      const clock = stopClock({ stateDir: sandbox, goalId: GOAL, stopAt: "07:00", now: () => time });
      expect(clock.reason()).toBeNull();
      time = at(2, 6, 59);
      expect(clock.reason()).toBeNull();
      time = at(2, 7);
      expect(clock.reason()).toContain("--stop-at");
      const byFile = stopClock({ stateDir: sandbox, goalId: GOAL, now: () => { throw new Error("Nobody asked for a time"); } });
      expect(byFile.reason()).toBeNull();
      fs.writeFileSync(path.join(sandbox, "STOP"), "");
      expect(byFile.reason()).toContain(path.join(sandbox, "STOP"));
    });
  });

  scenario("a group that is being built is finished, the next one does not begin, and nothing is lost", async () => {
    await goal([group(), group({ id: "b", output_paths: ["src/b.ts"], outcome_ids: [], depends_on: [needs("a", "mutex")] })]);
    const file = await stopFile();
    let agents = 0;
    const stopsMeanwhile: Handler = (brief) => {
      agents++;
      fs.writeFileSync(file, "");
      return builds20(brief);
    };
    const paused = await run(stopsMeanwhile);
    expect(paused.run).toMatchObject({ status: "PAUSED", problemCode: null });
    for (const said of [file, "group 'b'"]) expect(paused.run.problemDetail).toContain(said);
    expect(paused.groups!.map((g) => [g.groupId, g.status])).toEqual([["a", "completed"]]);
    const before = agents;
    expect((await run()).run.status).toBe("PAUSED"); // As long as the file is there
    fs.rmSync(file);
    const done = await run((brief) => {
      agents++;
      if (brief.role === "implementer") write("src/b.ts", source(22), brief.cwd);
    });
    expect([done.run.status, agents - before]).toEqual(["VERIFIED", 2]); // The builder and the reviewer of `b`
  });

  scenario("--stop-at stops before a repair, which is not counted, and the next run begins it", async () => {
    await goal([group()]);
    let time = at(1, 23);
    const stopped = await run((brief) => {
      time = at(2, 8);
      return buildsWrong(brief);
    }, { stopAt: "07:00", now: () => time });
    expect(stopped.run).toMatchObject({ status: "PAUSED", repairsUsed: 0, activeRepairJson: null, problemDetail: expect.stringContaining("Repair 1/1 is next") });
    expect((await run(builds20)).run).toMatchObject({ status: "VERIFIED", repairsUsed: 1 });
    await expect(run(builds20, { stopAt: "25:00" })).rejects.toThrow("HH:MM");
  });

  scenario("with a pull request for each group it stops commands, builders and repairs, and records like the other way", async () => {
    await goal([scan(), group({ depends_on: [needs("scan")] })], {}, "mode_a_prs");
    const file = await stopFile();
    const stops = async (handler?: Handler) => {
      fs.writeFileSync(file, "");
      const { run: paused } = await run(handler);
      expect(paused).toMatchObject({ status: "PAUSED", problemCode: null });
      expect(paused.problemDetail).toContain(file);
      fs.rmSync(file);
    };
    await stops();
    expect(linesOf(scanLog())).toEqual([]);

    // It comes while the group is built: that is finished and verified, and its repair waits
    const { run: paused } = await run((brief) => {
      fs.writeFileSync(file, "");
      return buildsWrong(brief);
    }, { recordEvidence: "on_ui_failure" });
    expect(paused.status).toBe("PAUSED");
    expect([linesOf(scanLog()), linesOf(pwLog())]).toEqual([["ran"], ["plain", "recorded"]]);
    expect(await recordings()).toMatchObject([{ status: "promoted", groupId: "a" }]);
    await stops();
    const done = await run(builds20);
    expect(done.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: null });
    expect(done.groups!.find((g) => g.groupId === "a")).toMatchObject({ deliveryPhase: "verified_ready", repairsUsed: 1 });
  });

  scenario("before the first group there is nothing but the message, also without a plan", async () => {
    await goal(null);
    const file = await stopFile();
    fs.writeFileSync(file, "");
    expect((await run()).run).toMatchObject({ status: "PAUSED", spentUsd: 0, repairsUsed: 0 });
    expect(buildEscalationDossier({ rootDir: dir, projectId: projectId(), goalId: GOAL })).toMatchObject({ run: { status: "PAUSED", halted: false }, nextCommands: ["sdd goal resume g"] });
  });
});

// --- What the agents are told -----------------------------------------------------------------------------------------

scenario("a builder knows how much it may change and how long it may take", async () => {
  await goal([group({ max_files: 3, max_lines: 42 })]);
  const seen: string[] = [];
  await run((brief) => {
    seen.push((brief.inlineContext ?? []).map((c) => c.content).join("\n"));
    return builds20(brief);
  }, { maxWallMs: 25 * 60_000 });
  expect(seen[0]).toContain("at most 3 file(s) and 42 changed line(s)");
  expect(seen[0]).toContain("at most 25 minute(s)");
});
