import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBlackBoxQa } from "../src/black-box-qa.ts";
import { findFlagProblems, readGoalFlags } from "../src/cli-flags.ts";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { buildFactoryUiSnapshot } from "../src/factory/ui-model.ts";
import { exportFactoryUiSnapshot } from "../src/factory/ui-server.ts";
import {
  type BoardCard, type BoardColumn, BOARD_MARKER, boardFactsOf, buildGoalBoard, COLUMN_OF_GOAL, COLUMN_OF_GROUP_DELIVERY, type GoalBoardFacts, projectGoal, renderGoalBoard, writeGoalBoard,
} from "../src/goal/board.ts";
import { approveGoalGate, approveGoalPlan, OPEN_PR_GATE_ID, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { type CaptureOptions, captureFailureEvidence, findPlanRecordingFlag } from "../src/goal/evidence-capture.ts";
import { MAX_PASS_VIDEOS_PER_RUN, passCaptureId, reconcileStaleRecordings, sha256Of } from "../src/goal/evidence-quota.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { readGoalStoreSnapshot, resolveGoalDbPathReadonly } from "../src/goal/readonly-store.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { buildGroupPrApprovalBinding, GoalStore, groupPublicationIntentToJson } from "../src/goal/store.ts";
import type { GoalDeliveryPhase, GoalGroupDeliveryPhase, GoalGroupRecord, GoalOutcomeIntent, GoalRunRecord, GoalStatus, OutcomeProofRecord, VerificationBinding } from "../src/goal/types.ts";
import { collectWorkspaceGoalsReadonly } from "../src/goal/ui-view.ts";
import { lacksRecording, verifyCandidateOutcomes, type VerifyCandidateOptions } from "../src/goal/verification.ts";
import { loadProject } from "../src/loader.ts";
import { runQaCli } from "../src/qa-cli.ts";
import { runCommand } from "../src/run-command.ts";
import { type ContainedExecutionContext, isolationIdentityOf } from "../src/sandbox/contained.ts";
import { ContainerNotRemovedError } from "../src/sandbox/runner.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/** `--record-evidence always`, and the goal board that shows whether there is a recording of what passed. */

const GOAL = "g";
const RUN = "goal-g-1";
const NOW = new Date("2026-12-01T00:00:00.000Z");
const SLOW = 180_000;
const SECRET = "S3cr3tValue";
const RUNNER = "node_modules/@playwright/test/cli.js";
/** `src/a.ts` has to return 20. Writes down each run, with the mode of the video and what the database says of the first run. */
const PLAYWRIGHT = `import fs from "node:fs";
import { Database } from "bun:sqlite";
const args = process.argv.slice(2);
const output = args.find((a) => a.startsWith("--output="))?.slice("--output=".length);
const config = args.find((a) => a.startsWith("--config="))?.slice("--config=".length);
const mode = config ? /video: "([a-z-]+)"/.exec(fs.readFileSync(config, "utf8"))?.[1] : "";
const known = output && process.env.STATE_DB ? new Database(process.env.STATE_DB, { readonly: true }).query("SELECT verdict FROM proofs").all().map((p) => p.verdict).join("+") : "";
fs.appendFileSync(process.env.PW_LOG, (output ? ["recorded", mode, known].filter(Boolean).join(" ") : "plain") + "\\n");
const value = (await import(process.cwd() + "/src/a.ts")).value();
const ok = value === 20 && !(output && process.env.SECOND_FAILS);
if (output) {
  fs.mkdirSync(output + "/case", { recursive: true });
  fs.writeFileSync(output + "/case/video.webm", "video of " + value);
}
if (!ok) console.error("Expected: 20\\nReceived: " + value);
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, flaky: process.env.FLAKY ? 1 : 0, executedIds: ["a"], failedIds: ok ? [] : ["a"], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;

let template: string;
let sandbox: string;
let dir: string;
const before = { SDD_STATE_DIR: process.env.SDD_STATE_DIR, SDD_GLOBAL_STATE_DIR: process.env.SDD_GLOBAL_STATE_DIR, SDD_FACTORY_ROLE: process.env.SDD_FACTORY_ROLE };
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
const filesIn = (folder: string): string[] => (fs.existsSync(folder) ? (fs.readdirSync(folder, { recursive: true }) as string[]).sort() : []);
const sha = (digit: string) => digit.repeat(40);

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-board-template-"));
  write("src/a.ts", source(20));
  write(RUNNER, PLAYWRIGHT);
  write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities: {} }, null, 2));
  git(["init", "-q", "-b", "main"]);
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"]]) git(["config", key, value]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-board-")));
  dir = path.join(sandbox, "project");
  fs.cpSync(template, dir, { recursive: true });
  delete process.env.SDD_STATE_DIR;
  delete process.env.SDD_FACTORY_ROLE;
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

const projectId = () => loadProject(dir).config.project.id;
async function withStore<T>(work: (store: GoalStore) => T | Promise<T>, goalId = GOAL, now?: () => Date): Promise<T> {
  const store = new GoalStore(dir, projectId(), goalId, now);
  try {
    return await work(store);
  } finally {
    store.close();
  }
}
const pwLog = () => path.join(sandbox, "pw.log");
const outcome = (id: string, kind: GoalOutcomeIntent["verification_kind"] = "qa_browser"): GoalOutcomeIntent => ({ id, description: `${id} is seen`, verification_kind: kind, ...(kind === "human_signoff" ? {} : { min_tests_executed: 1 }) });
const binding = (over: Partial<VerificationBinding> = {}, env: Record<string, string> = {}): VerificationBinding => ({
  outcome_id: "OUT-A", verification_kind: "qa_browser", argv: [process.execPath, RUNNER, "test"], min_tests_executed: 1, reporter: { kind: "json-summary", output_path: "report.json" },
  pinned_checkers: pinCheckerBlobs(dir, [RUNNER]), env_values: { BASE_URL: "http://127.0.0.1:9", PW_LOG: pwLog(), ...env }, ...over,
});

// --- Recordings -------------------------------------------------------------------------------------------------------

describe("--record-evidence always", () => {
  /** Verifies HEAD, as the coordinator does it. */
  const verify = (bindings: VerificationBinding[], over: Partial<VerifyCandidateOptions> = {}) => {
    initGoalScaffold(dir, { id: GOAL, title: "T", goal: "G", outcomes: bindings.map((b) => outcome(b.outcome_id, b.verification_kind)) });
    saveVerificationPlan(dir, GOAL, bindings);
    const { spec, specSha, verificationPlan, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    fs.rmSync(path.join(dir, ".sdd/goals", GOAL), { recursive: true });
    return withStore(async (store) => {
      fs.rmSync(pwLog(), { force: true });
      const result = await verifyCandidateOutcomes({
        rootDir: dir, store, spec, specSha, plan: verificationPlan!, verificationPlanSha: verificationPlanSha!, planRevision: 1, runId: RUN, candidateSha: git(["rev-parse", "HEAD"]), recordEvidence: "always", onEvent: (msg) => events.push(msg), ...over,
      });
      return { ...result, ran: linesOf(pwLog()), rows: store.listEvidenceRecordings(), evidence: result.proofs.map((p) => p.details.evidence as Record<string, unknown> | undefined), stateDir: store.stateDir, saved: store.listProofsForTree(result.treeSha, verificationPlanSha!) };
    });
  };

  test("what passed is recorded too, with the video always on, and only after its verdict was saved", async () => {
    await withStore(() => {});
    const db = resolveGoalDbPathReadonly(dir, projectId(), GOAL);
    const { status, ran, rows, evidence, proofs, saved } = await verify([binding({}, { STATE_DB: db })]);
    expect([status, ran]).toEqual(["VERIFIED", ["plain", "recorded on PASS"]]);
    const id = passCaptureId(proofs[0].proofKey, proofs[0].candidateSha, null);
    expect(id).toMatch(/^pass:[0-9a-f]{32}$/);
    expect(rows).toMatchObject([{ status: "promoted", mode: "always", clusterFingerprint: id, groupId: null }]);
    expect(evidence[0]).toMatchObject({ captured: true, clusterFingerprint: id, kind: "video", failedAgain: false });
    expect(evidence[0]).not.toHaveProperty("pass2Disagreed");
    expect(path.basename(rows[0].artifactPath!)).toMatch(/^pass-[0-9a-f]{32}-[0-9a-f]{8}\.webm$/);
    expect(saved[0]).toMatchObject({ verdict: "PASS", details: { evidence: { captured: true } } });
    expect(events.join("\n")).toContain("The passed check of outcome 'OUT-A' was recorded");
  }, SLOW);

  test("what failed is recorded as before, what gave no clear verdict is not, and the other modes leave a pass alone", async () => {
    for (const recordEvidence of ["off", "on_ui_failure", "on_escalation"] as const) expect((await verify([binding()], { recordEvidence, isEscalation: true, noProofCache: true })).ran).toEqual(["plain"]);
    const flaky = await verify([binding({}, { FLAKY: "1" })]);
    expect([flaky.status, flaky.ran, flaky.rows]).toEqual(["INCONCLUSIVE", ["plain"], []]);
    write("src/a.ts", source(0));
    commitAll("wrong");
    const { status, ran, rows } = await verify([binding()]);
    expect([status, ran]).toEqual(["FAILED", ["plain", "recorded retain-on-failure"]]);
    expect(rows).toMatchObject([{ status: "promoted", clusterFingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) }]);
  }, SLOW);

  test("a proof from before is reused only with the recording of exactly this candidate, as it was made", async () => {
    await verify([binding()], { recordEvidence: "off" });
    expect((await verify([binding()], { recordEvidence: "off" })).ran).toEqual([]);
    const first = await verify([binding()]);
    expect(first.ran).toEqual(["plain", "recorded on"]);
    const again = await verify([binding()]);
    expect([again.ran, again.proofs[0].reusedFromCache]).toEqual([[], true]);

    const file = first.rows[0].artifactPath!;
    for (const spoil of [() => fs.writeFileSync(file, "vide0 of 20"), () => fs.rmSync(file), () => (fs.rmSync(file), fs.symlinkSync(pwLog(), file))]) {
      const current = (await verify([binding()])).rows.findLast((r) => r.status === "promoted")!.artifactPath!;
      if (current !== file) fs.renameSync(current, file);
      new Database(resolveGoalDbPathReadonly(dir, projectId(), GOAL)).query("UPDATE evidence_recordings SET artifact_path = ? WHERE status = 'promoted'").run(file);
      expect((await verify([binding()])).ran).toEqual([]);
      spoil();
      const repaired = await verify([binding()]);
      expect(repaired.ran).toEqual(["plain", "recorded on"]);
      expect(repaired.rows.filter((r) => r.status === "promoted")).toHaveLength(1);
      expect(repaired.evidence[0]).toMatchObject({ captured: true });
    }

    git(["commit", "-q", "--allow-empty", "-m", "the same files"]);
    expect((await verify([binding()])).ran).toEqual(["plain", "recorded on"]);
    expect((await verify([binding()], { groupId: "a" })).ran).toEqual(["plain", "recorded on"]);
    expect((await verify([binding()], { groupId: "a" })).ran).toEqual([]);
  }, SLOW);

  test("outcomes that passed never share a recording, and leave room for failures", async () => {
    const ids = ["OUT-A", "OUT-B", "OUT-C", "OUT-D"];
    const { evidence, rows } = await verify(ids.map((outcome_id) => binding({ outcome_id })));
    expect(evidence.map((e) => e!.captured)).toEqual([true, true, true, false]);
    expect(evidence[3]).toMatchObject({ reason: "pass_video_count_quota" });
    expect(new Set(rows.map((r) => r.clusterFingerprint)).size).toBe(MAX_PASS_VIDEOS_PER_RUN);
    write("src/a.ts", source(0));
    commitAll("wrong");
    expect((await verify([binding()])).evidence[0]).toMatchObject({ captured: true });
  }, SLOW);

  test("the room for what passed is limited by its number and its bytes, in the same step as everything else", () => withStore((store) => {
    const ask = (clusterFingerprint: string, passLimits?: { maxVideos: number; maxBytes: number }) =>
      store.reserveEvidenceRecording({ runId: RUN, goalId: GOAL, clusterFingerprint, mode: "always", pendingDir: `/x/${clusterFingerprint}`, reserveBytes: 50, maxVideosPerRun: 5, maxTotalBytes: 200, passLimits });
    expect(ask("pass:1", { maxVideos: 3, maxBytes: 99 })).toMatchObject({ allowed: true });
    expect(ask("pass:2", { maxVideos: 3, maxBytes: 99 })).toEqual({ allowed: false, reason: "pass_bytes_quota" });
    expect(ask("pass:2", { maxVideos: 1, maxBytes: 999 })).toEqual({ allowed: false, reason: "pass_video_count_quota" });
    for (const n of [2, 3]) expect(ask(`pass:${n}`, { maxVideos: 3, maxBytes: 150 })).toMatchObject({ allowed: true });
    expect(ask("failure")).toMatchObject({ allowed: true });
    expect(ask("another")).toEqual({ allowed: false, reason: "bytes_quota" });
  }));

  test("a second run that fails changes no verdict, and is said", async () => {
    const { status, proofs, evidence, saved } = await verify([binding({}, { SECOND_FAILS: "1" })]);
    expect([status, proofs[0].verdict, saved[0].verdict, saved[0].testsFailed]).toEqual(["VERIFIED", "PASS", "PASS", 0]);
    expect(evidence[0]).toMatchObject({ captured: true, pass2Disagreed: true, recordedRunStatus: "failed_on_replay" });
    expect(saved[0].details.evidence).toEqual(evidence[0]);
    expect(events.join("\n")).toContain("The first verdict stands");
  }, SLOW);

  const capture = (store: GoalStore, over: Partial<CaptureOptions>) =>
    captureFailureEvidence({
      store, runId: RUN, goalId: GOAL, groupId: null, mode: "always", verdict: "PASS", clusterFingerprint: passCaptureId("key", sha("a"), null), cwd: dir,
      binding: { outcome_id: "OUT-A", verification_kind: "qa_browser", argv: ["playwright", "test"], env_values: { BASE_URL: "http://127.0.0.1:9" } },
      run: async () => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, missingBinary: false, envKeysUsed: [] }), ...over,
    });

  test("what goes wrong is a reason, and a container that may still run is quarantined and preserved", () => withStore(async (store) => {
    expect(await capture(store, {})).toMatchObject({ captured: false, reason: "nothing_recorded" });
    expect(await capture(store, { run: async () => { throw new Error("no browser"); } })).toMatchObject({ captured: false, reason: "capture_failed: no browser" });
    let capturedPendingDir = "";
    await expect(capture(store, {
      run: async (_argv, _timeout, pendingDir) => {
        capturedPendingDir = pendingDir;
        fs.writeFileSync(path.join(pendingDir, "still-running.txt"), "active");
        throw new ContainerNotRemovedError("it still runs");
      },
    })).rejects.toBeInstanceOf(ContainerNotRemovedError);
    expect(await capture(store, { binding: { outcome_id: "OUT-A", verification_kind: "qa_browser", argv: ["playwright", "test", "https://example.com"] } })).toMatchObject({ captured: false, reason: "target_not_local" });
    const recordings = store.listEvidenceRecordings();
    expect(recordings.map((r) => r.status)).toEqual(["failed", "failed", "quarantined"]);
    // P0 #9: pending directory of a quarantined container is NOT deleted, even after stale-recording reconciliation
    expect(fs.existsSync(capturedPendingDir)).toBe(true);
    expect(reconcileStaleRecordings({ store, evidenceRootAbs: path.join(store.stateDir, "evidence"), runId: RUN }).abandoned).toEqual([]);
    expect(fs.existsSync(capturedPendingDir)).toBe(true);
    // And the quarantined slot stays reserved against duplicate capture / quota bypass
    expect(store.reserveEvidenceRecording({
      runId: RUN, goalId: GOAL, clusterFingerprint: passCaptureId("key", sha("a"), null), mode: "always", pendingDir: "/x/dup", reserveBytes: 10, maxVideosPerRun: 5, maxTotalBytes: 1000,
    })).toEqual({ allowed: false, reason: "already_captured" });
  }));

  test("the QA runner is told to keep what passed, and only then; the plan cannot ask for it even after --", () => withStore(async (store) => {
    const asked = async (verdict: "PASS" | "FAIL") => {
      let argv: string[] = [];
      await capture(store, {
        verdict, clusterFingerprint: verdict, binding: { outcome_id: "OUT-A", verification_kind: "qa_browser", argv: ["black-box-qa", "run", "--env", "local", "--ui-url", "http://127.0.0.1:9"] },
        run: async (args) => {
          argv = args;
          return { ok: verdict === "PASS", exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, missingBinary: false, envKeysUsed: [] };
        },
      });
      return argv;
    };
    expect(await asked("PASS")).toContain("--retain-on-pass=true");
    expect((await asked("FAIL")).join(" ")).not.toContain("retain-on-pass");
    expect(findPlanRecordingFlag(["black-box-qa", "run", "--retain-on-pass"])).toBe("--retain-on-pass");
    expect(findPlanRecordingFlag(["black-box-qa", "run", "--retain-on-pass=false"])).toBeNull();
    // P0 #5: flags placed after `--` must still be rejected (matching qa-cli.ts parseQaArgs)
    expect(findPlanRecordingFlag(["black-box-qa", "run", "--", "--record-video"])).toBe("--record-video");
    expect(findPlanRecordingFlag(["black-box-qa", "run", "--", "--record-trace=true"])).toBe("--record-trace=true");
    expect(findPlanRecordingFlag(["black-box-qa", "run", "--", "--retain-on-pass"])).toBe("--retain-on-pass");
    expect(await capture(store, {
      clusterFingerprint: "after-dash", binding: { outcome_id: "OUT-A", verification_kind: "qa_browser", argv: ["black-box-qa", "run", "--env", "local", "--", "--allow-non-local"] },
    })).toMatchObject({ captured: false, reason: "target_not_local" });
    expect(readGoalFlags({ "record-evidence": "always" }).recordEvidence).toBe("always");
  }));

  const fakeContained = (overrides: Partial<ContainedExecutionContext> = {}): ContainedExecutionContext => ({
    tier: "contained",
    engine: "docker",
    runtime: "runc",
    image: "worker:1",
    inspectedImageId: `sha256:${"a".repeat(64)}`,
    playwrightImage: "pw:1",
    inspectedPlaywrightImageId: `sha256:${"b".repeat(64)}`,
    platform: process.platform,
    rootless: false,
    proxyHost: null,
    policy: { tier: "contained", engine: "docker", runtime: "runc", image: "worker:1", playwrightImage: "pw:1", playwrightImageIsNamed: true, requireImageDigest: false, requireStrictNetwork: false, network: { mode: "none", allowDomains: [] }, passEnv: [], allowHostEnv: [] },
    agentNetworkEnforcement: "none",
    remote: null,
    identity: "contained-worker-id",
    auditLogPath: path.join(sandbox, "egress.jsonl"),
    ...overrides,
  });

  test("lacksRecording requires the same proof to satisfy both isolation identity and verified clip", () => withStore((store) => {
    const ctx = fakeContained();
    const plan = { schema_version: 1 as const, goal_id: GOAL, spec_sha: "s", bindings: [{ outcome_id: "OUT-A", verification_kind: "qa_browser" as const, argv: ["playwright", "test"] }] };
    const candidateSha = sha("a");
    const hostProof = proof("OUT-A", { proofKey: "key-host", candidateSha, details: {} });
    const containedId = isolationIdentityOf(ctx, "playwright");
    const containedProof = proof("OUT-A", { proofKey: "key-contained", candidateSha, details: { isolationIdentity: containedId } });
    // Attach verified PASS clip ONLY to hostProof
    const reserved = store.reserveEvidenceRecording({ runId: RUN, goalId: GOAL, clusterFingerprint: passCaptureId(hostProof.proofKey, candidateSha, null), mode: "always", pendingDir: "/x/h", reserveBytes: 10, maxVideosPerRun: 5, maxTotalBytes: 1000 });
    if (!reserved.allowed) throw new Error(reserved.reason);
    const clipFile = path.join(store.stateDir, "evidence", RUN, "host-pass.webm");
    fs.mkdirSync(path.dirname(clipFile), { recursive: true });
    fs.writeFileSync(clipFile, "host-clip");
    store.promoteEvidenceRecording({ recordingId: reserved.recordingId, artifactPath: clipFile, artifactBytes: 9, sha256: sha256Of(Buffer.from("host-clip")) });

    // P0 #8: contained run must NOT treat hostProof's clip as covering containedProof
    expect(lacksRecording(store, [hostProof, containedProof], plan, "always", { candidateSha, groupId: null, contained: ctx })).toBe(true);
    expect(lacksRecording(store, [hostProof, containedProof], plan, "always", { candidateSha, groupId: null, contained: null })).toBe(false);

    // Once containedProof itself has a verified clip, lacksRecording becomes false
    const reserved2 = store.reserveEvidenceRecording({ runId: RUN, goalId: GOAL, clusterFingerprint: passCaptureId(containedProof.proofKey, candidateSha, null), mode: "always", pendingDir: "/x/c", reserveBytes: 100, maxVideosPerRun: 5, maxTotalBytes: 1000 });
    if (!reserved2.allowed) throw new Error(reserved2.reason);
    const clipFile2 = path.join(store.stateDir, "evidence", RUN, "contained-pass.webm");
    fs.writeFileSync(clipFile2, "contained-clip");
    store.promoteEvidenceRecording({ recordingId: reserved2.recordingId, artifactPath: clipFile2, artifactBytes: 14, sha256: sha256Of(Buffer.from("contained-clip")) });
    expect(lacksRecording(store, [hostProof, containedProof], plan, "always", { candidateSha, groupId: null, contained: ctx })).toBe(false);
  }));
});

describe("black-box-qa --retain-on-pass", () => {
  test("keeps the recording of what passed, which is deleted without it", async () => {
    const target = path.join(sandbox, "target");
    write("ui.spec.ts", "// The runner is a script here\n", target);
    write("bin/playwright", `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const valueOf = (name) => process.argv.find((a) => a.startsWith(name + "="))?.slice(name.length + 1);
fs.writeFileSync(path.join(valueOf("--output"), "video.webm"), /video: "([a-z-]+)"/.exec(fs.readFileSync(valueOf("--config"), "utf8"))[1]);
process.exit(fs.existsSync("fails") ? 1 : 0);
`, target);
    fs.chmodSync(path.join(target, "bin/playwright"), 0o755);
    const server = Bun.serve({ port: 0, fetch: () => new Response("<html><body>hi</body></html>", { headers: { "content-type": "text/html" } }) });
    const reports = path.join(target, ".qa-reports");
    const videos = () => filesIn(path.join(reports, "evidence")).filter((f) => f.endsWith(".webm"));
    const qa = (over: { retainOnPass?: boolean; recordVideo?: boolean } = {}) => runBlackBoxQa({
      targetRoot: target, explicitEnvironment: "local", recordVideo: true, allowExternalRunners: true, writeReports: false, binaryProbe: (name) => (name === "playwright" ? path.join(target, "bin/playwright") : null),
      configOverride: { environment: "local", surfaces: { ui: { url: `http://127.0.0.1:${server.port}`, playwright_spec: "ui.spec.ts" } } }, ...over,
    });
    try {
      expect(await qa()).not.toHaveProperty("passEvidence");
      expect(videos()).toEqual([]);
      const kept = await qa({ retainOnPass: true });
      expect(kept.passEvidence).toMatchObject([{ kind: "playwright-video", bytes: 2 }]); // "on"
      expect(fs.readFileSync(path.join(reports, kept.passEvidence![0].path), "utf8")).toBe("on");
      expect(videos()).toHaveLength(1);
      expect(filesIn(path.join(reports, "evidence/.pending"))).toEqual([]);
      write("fails", "", target);
      const failed = await qa({ retainOnPass: true });
      expect(failed.passEvidence).toBeUndefined();
      expect(failed.report.findings.find((f) => f.adapter === "playwright")?.artifacts?.map((a) => a.kind)).toContain("playwright-video");
    } finally {
      server.stop(true);
    }
  }, SLOW);

  test("needs something to record", async () => {
    write("t/.keep", "");
    expect(await runQaCli(["run", "--root", path.join(dir, "t"), "--retain-on-pass"])).toBe(1);
  });

  test("sandboxed Playwright PASS video uses pw-record.config.mjs with video on and does not force --trace=on", async () => {
    const target = path.join(sandbox, "sbx-target");
    const fakeBin = path.join(sandbox, "fake-docker-bin");
    const observedPath = path.join(sandbox, "docker-observed.json");
    write("ui.spec.ts", "// sandbox spec\n", target);
    write("docker", `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("Docker version 27.0.0"); process.exit(0); }
if (args[0] === "info") { console.log(JSON.stringify({ SecurityOptions: [], Runtimes: { runc: {} } })); process.exit(0); }
if (args[0] === "image" && args[1] === "inspect") { console.log("sha256:${"c".repeat(64)}"); process.exit(0); }
if (args[0] === "rm") { process.exit(0); }
if (args[0] === "run") {
  let hostOut = "";
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "-v" || args[i] === "--volume") && args[i + 1]?.includes(":/tmp/pw-out")) {
      hostOut = args[i + 1].split(":/tmp/pw-out")[0];
    }
  }
  const cfgPath = path.join(hostOut, "pw-record.config.mjs");
  const cfg = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
  fs.writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({ args, cfg }));
  fs.writeFileSync(path.join(hostOut, "video.webm"), "sandbox-video");
  process.exit(0);
}
process.exit(0);
`, fakeBin);
    fs.chmodSync(path.join(fakeBin, "docker"), 0o755);
    const server = Bun.serve({ port: 0, fetch: () => new Response("<html><body>hi</body></html>", { headers: { "content-type": "text/html" } }) });
    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath ?? ""}`;
    try {
      const kept = await runBlackBoxQa({
        targetRoot: target, explicitEnvironment: "local", allowExternalRunners: true, sandboxMode: "docker", sandboxRuntime: "runc", recordVideo: true, recordTrace: false, retainOnPass: true, writeReports: false,
        configOverride: { environment: "local", surfaces: { ui: { url: `http://127.0.0.1:${server.port}`, playwright_spec: "ui.spec.ts" } } },
      });
      const observed = JSON.parse(fs.readFileSync(observedPath, "utf8")) as { args: string[]; cfg: string };
      expect(observed.args).toContain("--config=/tmp/pw-out/pw-record.config.mjs");
      expect(observed.args.some((a) => a.startsWith("--trace"))).toBe(false);
      expect(observed.cfg).toContain('video: "on"');
      expect(observed.cfg).toContain('trace: "off"');
      expect(kept.passEvidence).toMatchObject([{ kind: "playwright-video", bytes: "sandbox-video".length }]);
    } finally {
      process.env.PATH = prevPath;
      server.stop(true);
    }
  }, SLOW);
});

// --- A goal -----------------------------------------------------------------------------------------------------------

const GIB = 1024 ** 3;
const HOST: HostCapacitySnapshot = {
  platform: "darwin", enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 1, totalMemoryBytes: 64 * GIB, availableMemoryBytes: 48 * GIB, memoryPressure: "normal", freeDiskBytes: 200 * GIB, sampledAt: NOW.toISOString(),
};
const pass: WorkerResult = { ok: true, summary: "PASS", durationMs: 1, issues: [] };
const builds20 = (brief: WorkerBrief): void => {
  if (brief.role === "implementer") write("src/a.ts", source(20, " // built"), brief.cwd);
};
/** GitHub, as far as this goes: nothing was ever published. */
const provider: DeliveryCommandRunner = (argv, options) => (argv[0] === "git" && argv[1] === "remote" ? { exitCode: 0, stdout: "https://github.com/Acme/repo.git\n", stderr: "" } : argv[0] === "git" ? runCommand(argv, options) : { exitCode: 0, stdout: "[]", stderr: "" });
const run = (over: Partial<RunGoalOptions> = {}) =>
  runGoal({ rootDir: dir, goalId: GOAL, mockHandler: (brief) => builds20(brief) ?? pass, onEvent: (msg) => events.push(msg), governor: new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => HOST }), deliveryRunCmd: provider, ...over });
/** A goal whose plan a person has approved. */
async function plannedGoal(delivery_mode: "local_handoff" | "mode_a_prs"): Promise<void> {
  write("src/a.ts", source(0));
  initGoalScaffold(dir, { id: GOAL, title: "Part", goal: "a is 20", outcomes: [outcome("OUT-A")] });
  const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, [binding()]);
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(dir, GOAL, { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode, groups: [{ id: "a", title: "Part a", engine: "direct-fix", objective: "Make a 20", output_paths: ["src/a.ts"], outcome_ids: ["OUT-A"] }] }, spec, specSha, verificationPlanSha);
  commitAll("goal");
  if (delivery_mode === "mode_a_prs") {
    const origin = path.join(sandbox, "origin.git");
    git(["clone", "-q", "--bare", dir, origin]);
    git(["remote", "add", "origin", origin]);
    git(["fetch", "-q", "origin"]);
  }
  expect((await run()).run.status).toBe("PLAN_GATE");
  expect(buildGoalBoard({ rootDir: dir, projectId: projectId() }).cards).toMatchObject([{ id: GOAL, column: "needs_you", status: "PLAN_GATE", yesCommand: "sdd goal approve --id g --gate gate_plan --actor <name>" }]);
  await approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });
}
const ranBy = async (over: Partial<RunGoalOptions>) => {
  fs.rmSync(pwLog(), { force: true });
  const { run: done, groups } = await run(over);
  return { done, group: groups?.find((g) => g.groupId === "a"), ran: linesOf(pwLog()) };
};

describe("A goal from its plan to the hand-over", () => {
  test("the shortcuts of a resume do not skip a recording that is missing, and an approval is of the commit that somebody saw", async () => {
    await plannedGoal("local_handoff");
    const built = await ranBy({});
    expect([built.done.status, built.ran]).toEqual(["VERIFIED", ["plain"]]);
    const board = () => buildGoalBoard({ rootDir: dir, projectId: projectId() }).cards[0];
    expect(board()).toMatchObject({ column: "needs_you", badge: "proven, waits for approval", proof: { passed: 1, total: 1, sha: built.done.candidateSha, browserTotal: 1, clipsVerified: 0 }, risks: ["no UI clip for 1 of 1 browser outcome"] });
    expect(board().yesCommand).toBe(`sdd goal approve --id g --gate gate_6_promote --actor <name> --expect-sha ${built.done.candidateSha}`);

    const approve = (expectSha?: string) => approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: "gate_6_promote", actor: "lead", expectSha });
    expect(() => approve(sha("b"))).toThrow(/Nothing was approved.*not at b{40}/);
    expect(await withStore((store) => store.listApprovals(GOAL))).toEqual([]);
    expect(approve(built.done.candidateSha!).candidateSha).toBe(built.done.candidateSha!);
    expect(board()).toMatchObject({ column: "needs_you", question: "It is approved. Go on?", yesCommand: "sdd goal resume g" });

    expect(await ranBy({})).toMatchObject({ done: { status: "HANDED_OFF" }, ran: [] });
    expect(board()).toMatchObject({ column: "needs_you", status: "HANDED_OFF", badge: "handed off locally — ready to merge", yesCommand: null });
    expect(await ranBy({})).toMatchObject({ done: { status: "HANDED_OFF" }, ran: [] });
    expect(await ranBy({ recordEvidence: "always" })).toMatchObject({ done: { status: "HANDED_OFF" }, ran: ["plain", "recorded on"] });
    expect(await ranBy({ recordEvidence: "always" })).toMatchObject({ done: { status: "HANDED_OFF" }, ran: [] });
    expect(board()).toMatchObject({ proof: { browserTotal: 1, clipsVerified: 1, clipRefs: [expect.stringMatching(/^evidence\/goal-g-[\w-]+\/pass-[0-9a-f]{32}-[0-9a-f]{8}\.webm$/)] }, risks: [] });
  }, SLOW);

  test("with a pull request for each group it is the same, and the board has a card for the group", async () => {
    await plannedGoal("mode_a_prs");
    const built = await ranBy({});
    expect([built.group?.deliveryPhase, built.ran]).toEqual(["verified_ready", ["plain"]]);
    const cards = () => buildGoalBoard({ rootDir: dir, projectId: projectId() }).cards;
    const { candidateSha } = built.group!;
    expect(cards()).toMatchObject([{
      id: "g/a", groupId: "a", column: "needs_you", status: "verified_ready", proof: { passed: 1, total: 1, sha: candidateSha, browserTotal: 1, clipsVerified: 0 },
      question: "Open a pull request with this candidate?", yesCommand: `sdd goal approve --id g --gate gate_open_pr --group a --actor <name> --expect-sha ${candidateSha}`,
    }]);
    expect((await ranBy({})).ran).toEqual([]);
    const recorded = await ranBy({ recordEvidence: "always" });
    expect([recorded.group?.deliveryPhase, recorded.ran]).toEqual(["verified_ready", ["plain", "recorded on"]]);
    expect((await ranBy({ recordEvidence: "always" })).ran).toEqual([]);
    expect(cards()).toMatchObject([{ proof: { clipsVerified: 1 }, risks: [] }]);

    const approve = (expectSha: string) => approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, groupId: "a", actor: "lead", expectSha, deliveryRunCmd: provider });
    expect(() => approve(sha("b"))).toThrow("Nothing was approved");
    approve(candidateSha!);
    expect(cards()).toMatchObject([{ id: "g/a", column: "proving", badge: "approved, goes on with the next resume" }]);
  }, SLOW);

  test("Mode A crash recovery with publicationIntentJson records missing clips before opening a new PR", async () => {
    await plannedGoal("mode_a_prs");
    const built = await ranBy({});
    expect([built.group?.deliveryPhase, built.ran]).toEqual(["verified_ready", ["plain"]]);
    const g = built.group!;
    const approval = approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, groupId: "a", actor: "lead", expectSha: g.candidateSha!, deliveryRunCmd: provider });
    // Simulate a crash right after saving publicationIntentJson before gh pr create ran
    await withStore((store) => {
      store.updateGroupDelivery(g.runId, g.planRevision, g.groupId, {
        deliveryPhase: "publishing",
        publicationIntentJson: groupPublicationIntentToJson({
          attempt: g.deliveryAttempt ?? 0, deliveryBranchName: g.deliveryBranchName!, candidateSha: g.candidateSha!, candidateTreeSha: g.candidateTreeSha!, verifiedBaseSha: g.verifiedBaseSha!,
          targetBranch: "main", stackParentGroupId: null, stackParentHeadSha: null, draft: false, provider: "github", repository: "Acme/repo", remote: "origin", approvalId: String(approval.id), createdAt: NOW.toISOString(),
        }),
      });
    });
    const prCreates: string[][] = [];
    const trackingProvider: DeliveryCommandRunner = (argv, options) => {
      if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "create") {
        prCreates.push(argv);
        return { exitCode: 0, stdout: "https://github.com/Acme/repo/pull/42\n", stderr: "" };
      }
      if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view") {
        return { exitCode: 0, stdout: JSON.stringify({ number: 42, url: "https://github.com/Acme/repo/pull/42", state: "OPEN", isDraft: false, headRefName: g.deliveryBranchName, headRefOid: g.candidateSha, baseRefName: "main" }), stderr: "" };
      }
      return provider(argv, options);
    };
    const resumed = await ranBy({ recordEvidence: "always", deliveryRunCmd: trackingProvider });
    // P0 #7: Must re-verify and record Pass 2 BEFORE creating the PR!
    expect(resumed.ran).toEqual(["plain", "recorded on"]);
    expect(prCreates).toHaveLength(1);
    expect(resumed.group).toMatchObject({ deliveryPhase: "pr_open", prId: "42", publicationIntentJson: null });
    expect(buildGoalBoard({ rootDir: dir, projectId: projectId() }).cards).toMatchObject([{ id: "g/a", proof: { clipsVerified: 1 }, risks: [] }]);
  }, SLOW);

  test("Mode A propagates ContainerNotRemovedError instead of swallowing it as a group delivery error", async () => {
    await plannedGoal("mode_a_prs");
    const built = await ranBy({});
    expect(built.group?.deliveryPhase).toBe("verified_ready");
    // Pass 1 succeeds in fake container; Pass 2 recording container fails `docker rm -f` -> ContainerNotRemovedError
    const fakeBin = path.join(sandbox, "stuck-docker-bin");
    const stuckMarker = path.join(sandbox, "stuck-name.txt");
    write("docker", `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("Docker version 27.0.0"); process.exit(0); }
if (args[0] === "info") { console.log(JSON.stringify({ SecurityOptions: [], Runtimes: { runc: {} } })); process.exit(0); }
if (args[0] === "image" && args[1] === "inspect") { console.log("sha256:${"d".repeat(64)}"); process.exit(0); }
if (args[0] === "run") {
  let workDir = "";
  let isRecording = false;
  let name = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--name") name = args[i + 1] ?? "";
    if ((args[i] === "-v" || args[i] === "--volume") && args[i + 1]?.includes(":/work")) workDir = args[i + 1].split(":/work")[0];
    if ((args[i] === "-v" || args[i] === "--volume") && args[i + 1]?.includes(":/run/sdd-out")) isRecording = true;
  }
  if (workDir) fs.writeFileSync(path.join(workDir, "report.json"), JSON.stringify({ executed: 1, passed: 1, failed: 0, skipped: 0, flaky: 0, executedIds: ["a"], failedIds: [], skippedIds: [] }));
  if (isRecording) { fs.writeFileSync(${JSON.stringify(stuckMarker)}, name); process.exit(125); }
  process.exit(0);
}
if (args[0] === "rm") {
  const stuck = fs.existsSync(${JSON.stringify(stuckMarker)}) ? fs.readFileSync(${JSON.stringify(stuckMarker)}, "utf8").trim() : "";
  if (stuck && args.includes(stuck)) { console.error("cannot remove container"); process.exit(1); }
  process.exit(0);
}
process.exit(0);
`, fakeBin);
    fs.chmodSync(path.join(fakeBin, "docker"), 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath ?? ""}`;
    try {
      const ctx: ContainedExecutionContext = {
        tier: "contained",
        engine: "docker",
        runtime: "runc",
        image: "worker:1",
        inspectedImageId: `sha256:${"d".repeat(64)}`,
        playwrightImage: "pw:1",
        inspectedPlaywrightImageId: `sha256:${"d".repeat(64)}`,
        platform: process.platform,
        rootless: false,
        proxyHost: null,
        policy: { tier: "contained", engine: "docker", runtime: "runc", image: "worker:1", playwrightImage: "pw:1", playwrightImageIsNamed: true, requireImageDigest: false, requireStrictNetwork: false, network: { mode: "none", allowDomains: [] }, passEnv: [], allowHostEnv: [] },
        agentNetworkEnforcement: "none",
        remote: null,
        identity: "contained-stuck-id",
        auditLogPath: path.join(sandbox, "egress.jsonl"),
      };
      const res = await ranBy({ contained: ctx, recordEvidence: "always" });
      // P0 #9: Must halt the whole run immediately with ENVIRONMENT_FAILURE (from coordinator.ts ContainerNotRemovedError handler), NOT block the group as DELIVERY_ERROR
      expect(res.done.status).toBe("ENVIRONMENT_FAILURE");
      expect(res.done.problemDetail).toContain("could not be removed");
      expect(res.group?.deliveryProblemCode).not.toBe("DELIVERY_ERROR");
      // And the recording reservation is quarantined with its pendingDir preserved!
      const recordings = await withStore((store) => store.listEvidenceRecordings());
      expect(recordings.some((r) => r.status === "quarantined" && r.pendingDir && fs.existsSync(r.pendingDir))).toBe(true);
    } finally {
      process.env.PATH = prevPath;
    }
  }, SLOW);
});

// --- The board --------------------------------------------------------------------------------------------------------

const runRecord = (over: Partial<GoalRunRecord> = {}): GoalRunRecord => ({
  goalId: GOAL, runId: RUN, specSha: "spec", verificationPlanSha: "checks", executionPlanSha: "plan", planRevision: 1, baseBranch: "main", baseSha: sha("0"), candidateSha: sha("a"), candidateTreeSha: "tree", verifiedBaseSha: null, initiativeId: "goal-g", worktreeDir: null,
  branchName: null, status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 10, problemCode: null, problemDetail: null, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), ...over,
});
const groupRecord = (groupId: string, over: Partial<GoalGroupRecord> = {}): Omit<GoalGroupRecord, "updatedAt"> => ({
  runId: RUN, planRevision: 1, groupId, groupHash: `hash-${groupId}`, engine: "direct-fix", initiativeId: `init-${groupId}`, status: "completed", baseSha: sha("0"), headSha: sha("1"), treeSha: null, repairsUsed: 0, candidateSha: sha("c"), candidateTreeSha: `tree-${groupId}`, verifiedBaseSha: sha("0"),
  deliveryBranchName: `b-${groupId}`, ...over,
});
const proof = (outcomeId: string, over: Partial<OutcomeProofRecord> = {}): OutcomeProofRecord => ({
  proofKey: `key-${outcomeId}-${over.treeSha ?? "tree"}`, outcomeId, candidateSha: sha("a"), treeSha: "tree", checkerBlobsSha: "c", verificationPlanSha: "checks", allowlistedEnvDigest: "e", verdict: "PASS", testsExecuted: 1, testsPassed: 1, testsFailed: 0, testsSkipped: 0,
  metricValue: null, reusedFromCache: false, summary: SECRET, details: {}, verifiedAt: NOW.toISOString(), ...over,
});
/** What the store has after `work`, with everything else that a card depends on made up. */
async function project(work: (store: GoalStore) => void, over: Partial<GoalBoardFacts> = {}, opts: { now?: Date; days?: number } = {}) {
  fs.rmSync(path.join(dir, ".git/sdd-state"), { recursive: true, force: true });
  await withStore(work, GOAL, () => NOW);
  const read = readGoalStoreSnapshot(dir, projectId(), GOAL, { noTempCopy: true });
  return projectGoal({ goalId: GOAL, read, outcomes: [{ id: "OUT-A", kind: "qa_browser" }, { id: "OUT-B", kind: "command" }], groupOutcomes: new Map([["a", ["OUT-A"]], ["b", ["OUT-B"]]]), clipOf: () => null, ...over }, { now: NOW, ...opts });
}
const columnOf = async (run: Partial<GoalRunRecord>): Promise<BoardColumn | "hidden"> => (await project((store) => store.upsertRun(runRecord(run)))).cards[0]?.column ?? "hidden";

describe("In which column a goal is", () => {
  // Every status by name: a new one does not compile until somebody has decided
  const EXPECTED: Record<GoalStatus, BoardColumn | "hidden"> = {
    PREFLIGHT: "planned", PLANNING: "planned", PLAN_GATE: "needs_you", EXECUTING: "building", INTEGRATING: "building", READY_FOR_VERIFICATION: "proving", VERIFYING: "proving", VERIFIED: "needs_you", HANDED_OFF: "needs_you", PR_OPEN: "needs_you",
    MERGED: "proving", POST_MERGE_VERIFYING: "proving", DELIVERED: "merged", REPAIR_PENDING: "building", INCONCLUSIVE: "needs_you", PAUSED: "needs_you", WAITING_FOR_HUMAN: "needs_you", PAUSED_VENDOR_LIMIT: "needs_you", BUDGET_EXCEEDED: "needs_you",
    ENVIRONMENT_FAILURE: "needs_you", UNKNOWN_EFFECT: "needs_you", FAILED: "needs_you", CANCELLED: "hidden",
  };
  test("follows from its status, and what nobody has merged is never merged", async () => {
    expect(COLUMN_OF_GOAL).toEqual(EXPECTED);
    for (const [status, column] of Object.entries(EXPECTED) as Array<[GoalStatus, BoardColumn | "hidden"]>) expect({ status, column: await columnOf({ status }) }).toEqual({ status, column });
    for (const status of ["VERIFIED", "HANDED_OFF", "PR_OPEN"] as const) {
      const [card] = (await project((store) => store.upsertRun(runRecord({ status })))).cards;
      expect([status, card.column, card.question !== null]).toEqual([status, "needs_you", true]);
    }
  });

  test.each<[GoalStatus, GoalDeliveryPhase, BoardColumn]>([
    ["EXECUTING", "merged", "proving"], ["PR_OPEN", "merged", "proving"], ["VERIFIED", "post_merge_verifying", "proving"], ["PR_OPEN", "pr_open", "needs_you"], ["WAITING_FOR_HUMAN", "post_merge_verifying", "needs_you"], ["FAILED", "merged", "needs_you"], ["DELIVERED", "delivered", "merged"],
  ])("%s with the delivery at %s: %s", async (status, deliveryPhase, column) => {
    expect(await columnOf({ status, deliveryPhase })).toBe(column);
  });

  test("no run, a database that cannot be read, and what left the board", async () => {
    const bare = { goalId: GOAL, outcomes: [], groupOutcomes: null, clipOf: () => null };
    expect(projectGoal({ ...bare, read: { ok: false, reason: "not_found" } }, { now: NOW }).cards).toMatchObject([{ column: "planned", status: "NOT_STARTED" }]);
    const unreadable = (error: string) => projectGoal({ ...bare, read: { ok: false, reason: "unreadable", error } }, { now: NOW }).cards;
    expect(unreadable(`unable to open /Users/${SECRET}/state.sqlite`)).toMatchObject([{ column: "needs_you", status: "UNREADABLE", risks: ["its database cannot be read"], yesCommand: "sdd goal dossier g" }]);
    expect(JSON.stringify(unreadable(SECRET))).not.toContain(SECRET);
    expect(await project((store) => store.upsertRun(runRecord({ status: "CANCELLED" })))).toEqual({ cards: [], cancelled: 1, olderMerged: 0 });
    const delivered = (days: number, back: number) => project((store) => store.upsertRun(runRecord({ status: "DELIVERED", deliveryPhase: "delivered" })), {}, { days, now: new Date(NOW.getTime() + back * 86_400_000) });
    expect((await delivered(7, 6)).cards).toHaveLength(1);
    expect(await delivered(7, 8)).toEqual({ cards: [], cancelled: 0, olderMerged: 1 });
  });
});

describe("Mode A: a card for each group", () => {
  const groupCards = async (groups: Array<Omit<GoalGroupRecord, "updatedAt">>, run: Partial<GoalRunRecord> = {}, work: (store: GoalStore) => void = () => {}, opts: { now?: Date } = {}) =>
    (await project((store) => {
      store.upsertRun(runRecord({ status: "WAITING_FOR_HUMAN", deliveryMode: "mode_a_prs", deliveryPhase: "groups_active", candidateSha: null, candidateTreeSha: null, ...run }));
      for (const g of groups) store.upsertGroup(g);
      work(store);
    }, {}, opts)).cards;

  // Also by name
  const EXPECTED: Record<GoalGroupDeliveryPhase, BoardColumn> = { none: "proving", verifying: "proving", verified_ready: "needs_you", publishing: "proving", pr_open: "needs_you", retarget_pending: "needs_you", merged: "merged" };
  test("follows from its delivery, its problem, and how far it is built", async () => {
    expect(Object.keys(COLUMN_OF_GROUP_DELIVERY).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const [deliveryPhase, column] of Object.entries(EXPECTED) as Array<[GoalGroupDeliveryPhase, BoardColumn]>) {
      const card = (await groupCards([groupRecord("a", { deliveryPhase })])).find((c) => c.groupId === "a")!;
      expect([deliveryPhase, card.column]).toEqual([deliveryPhase, column]);
    }
    const built = async (over: Partial<GoalGroupRecord>, run: Partial<GoalRunRecord> = {}) => (await groupCards([groupRecord("a", over)], run)).find((c) => c.groupId === "a")!.column;
    for (const [status, column] of [["pending", "planned"], ["executing", "building"], ["executed", "building"], ["completed", "proving"], ["failed", "needs_you"]] as const) expect([status, await built({ status, deliveryPhase: "none" })]).toEqual([status, column]);
    // While the goal runs, nobody can approve anything
    expect(await built({ deliveryPhase: "verified_ready" }, { status: "EXECUTING" })).toBe("proving");
    for (const [deliveryProblemCode, column] of [["OUTCOME_REPAIR", "building"], ["PARENT_REOPENED", "proving"], ["PR_CLOSED", "needs_you"], ["MERGE_CONFLICT", "needs_you"]] as const) expect([deliveryProblemCode, await built({ deliveryPhase: "pr_open", deliveryProblemCode })]).toEqual([deliveryProblemCode, column]);
    expect(await built({ deliveryPhase: "merged", deliveryProblemCode: "PR_CLOSED" })).toBe("merged");
  });

  test("repairs and groups without commits have none, and one on top of another waits for it", async () => {
    const cards = await groupCards([
      groupRecord("a", { deliveryPhase: "pr_open", prId: "7", prUrl: "https://github.com/acme/repo/pull/7" }), groupRecord("b", { deliveryPhase: "pr_open", stackParentGroupId: "a" }), groupRecord("scan", { engine: "code-node" }), groupRecord("__repair_a_1__", { status: "failed" }), { ...groupRecord("old"), planRevision: 0 },
    ]);
    expect(cards.map((c) => [c.id, c.column])).toEqual([["g/a", "needs_you"], ["g/b", "proving"]]);
    expect(cards[0]).toMatchObject({ prRef: { id: "7", url: "https://github.com/acme/repo/pull/7" }, question: "Merge the pull request? Then resume.", yesCommand: "sdd goal resume g" });
  });

  test("proofs count for the group that has the outcome, and only on its own files", async () => {
    const cards = await groupCards([groupRecord("a", { deliveryPhase: "verified_ready" }), groupRecord("b", { deliveryPhase: "verified_ready" })], {}, (store) => {
      store.saveProof(proof("OUT-A", { treeSha: "tree-a" }));
      store.saveProof(proof("OUT-B", { treeSha: "tree-a" })); // Not one of its own
      store.saveProof(proof("OUT-B", { treeSha: "tree-old", verifiedAt: "2026-12-02T00:00:00.000Z" }));
    });
    expect(cards.map((c) => [c.groupId, c.proof.passed, c.proof.total])).toEqual([["a", 1, 1], ["b", 0, 1]]);
    expect(cards[1].risks).toEqual(["1 outcome not proven on this candidate"]);
  });

  test("a problem of the whole goal has a card of its own only when no group has it", async () => {
    const ids = async (run: Partial<GoalRunRecord>, group: Partial<GoalGroupRecord>) => (await groupCards([groupRecord("a", group)], run)).map((c) => c.id);
    expect(await ids({ status: "BUDGET_EXCEEDED", problemCode: "budget" }, { deliveryPhase: "pr_open" })).toEqual(["g", "g/a"]);
    expect(await ids({ problemCode: "merge-refused" }, { deliveryPhase: "pr_open", deliveryProblemCode: "PR_CLOSED" })).toEqual(["g/a"]);
    expect(await ids({ problemCode: "merge-refused" }, { deliveryPhase: "merged" })).toEqual(["g", "g/a"]);
    expect(await ids({ status: "CANCELLED" }, { deliveryPhase: "pr_open" })).toEqual([]);
  });

  test("an approval counts only for exactly this candidate, and not for ever", async () => {
    const group = groupRecord("a", { deliveryPhase: "verified_ready" });
    const about = { goalId: GOAL, runId: RUN, gateId: "gate_open_pr", groupId: "a", candidateSha: sha("c"), planRevision: 1, specSha: "spec", verificationPlanSha: "checks", executionPlanSha: "plan", verifiedBaseSha: sha("0") };
    const bound = { goalId: GOAL, runId: RUN, groupId: "a", planRevision: 1, groupHash: "hash-a", candidateSha: sha("c"), specSha: "spec", verificationPlanSha: "checks", executionPlanSha: "plan", verifiedBaseSha: sha("0"), provider: "github" as const, repository: "acme/repo", targetBranch: "main", remote: "origin", deliveryBranchName: "b-a", deliveryAttempt: 0 };
    const column = async (over: object = {}, hours = 0, binding: object = {}, phase: GoalGroupDeliveryPhase = "verified_ready") => {
      const cards = await groupCards([{ ...group, deliveryPhase: phase }], {}, (store) => void store.recordApproval({ ...about, bindingJson: buildGroupPrApprovalBinding({ ...bound, ...binding }), actor: "lead", ttlHours: 24, ...over }), { now: new Date(NOW.getTime() + hours * 3_600_000) });
      return [cards.find((c) => c.groupId === "a")!.column, cards.find((c) => c.groupId === "a")!.risks.filter((r) => r.includes("approval"))];
    };
    expect(await column()).toEqual(["proving", []]);
    expect(await column({}, 24)).toEqual(["needs_you", ["its approval is over, so somebody has to approve it again"]]);
    expect(await column({}, 24, {}, "publishing")).toEqual(["needs_you", [expect.any(String)]]);
    for (const other of [{ candidateSha: sha("d") }, { specSha: "other" }, { executionPlanSha: "other" }, { verificationPlanSha: "other" }, { runId: "other" }, { groupId: "b" }, { groupId: null }, { planRevision: 2 }, { verifiedBaseSha: sha("9") }]) expect([other, (await column(other))[0]]).toEqual([other, "needs_you"]);
    for (const other of [{ groupHash: "other" }, { deliveryBranchName: "other" }, { deliveryAttempt: 1 }]) expect([other, (await column({}, 0, other))[0]]).toEqual([other, "needs_you"]);
  });

  test("a sign-off is asked for where it belongs", async () => {
    const [card, ...more] = await groupCards([groupRecord("a", { deliveryPhase: "verifying" })], { problemDetail: `Group 'a': sign off 'sdd goal approve --id g --gate outcome:OUT-A --group a --actor <name>' for cccccccc` });
    expect(more).toEqual([]);
    expect(card).toMatchObject({ id: "g/a", column: "needs_you", question: "Does this outcome look right?", yesCommand: `sdd goal approve --id g --gate outcome:OUT-A --group a --actor <name> --expect-sha ${sha("c")}` });
  });
});

describe("What is on a card", () => {
  const withClip = async (spoil: (file: string, store: GoalStore) => void = () => {}, over: { candidateSha?: string; groupId?: string } = {}) => {
    fs.rmSync(path.join(dir, ".git/sdd-state"), { recursive: true, force: true });
    await withStore((store) => {
      store.upsertRun(runRecord({ status: "VERIFIED" }));
      const passed = store.saveProof(proof("OUT-A"));
      const reserved = store.reserveEvidenceRecording({ runId: RUN, goalId: GOAL, clusterFingerprint: passCaptureId(passed.proofKey, over.candidateSha ?? sha("a"), over.groupId), mode: "always", pendingDir: "/x", reserveBytes: 100, maxVideosPerRun: 5, maxTotalBytes: 1_000 });
      if (!reserved.allowed) throw new Error(reserved.reason);
      const file = path.join(store.stateDir, "evidence", RUN, "pass-1.webm");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "video");
      store.promoteEvidenceRecording({ recordingId: reserved.recordingId, artifactPath: file, artifactBytes: 5, sha256: sha256Of(Buffer.from("video")) });
      spoil(file, store);
    }, GOAL, () => NOW);
    const facts = boardFactsOf({ rootDir: dir, projectId: projectId(), goalId: GOAL, read: readGoalStoreSnapshot(dir, projectId(), GOAL) });
    const [card] = projectGoal({ ...facts, outcomes: [{ id: "OUT-A", kind: "qa_browser" }] }, { now: NOW }).cards;
    return card;
  };

  test("a recording counts only as the file that was made, in its place, for this candidate", async () => {
    expect(await withClip()).toMatchObject({ proof: { browserTotal: 1, clipsVerified: 1, clipRefs: [`evidence/${RUN}/pass-1.webm`] }, risks: [] });
    const outside = path.join(sandbox, "video.webm");
    fs.writeFileSync(outside, "video");
    const move = (file: string, store: GoalStore) => store.giveUpLostRecording(store.listEvidenceRecordings()[0].recordingId) && fs.existsSync(file);
    const spoiled: Array<Parameters<typeof withClip>> = [
      [(file) => fs.rmSync(file)], [(file) => fs.writeFileSync(file, "vide0")], [(file) => fs.appendFileSync(file, "x")], [(file) => (fs.rmSync(file), fs.symlinkSync(outside, file))], [move], [() => {}, { candidateSha: sha("b") }], [() => {}, { groupId: "a" }],
      [(_file, store) => void new Database(path.join(store.stateDir, "state.sqlite")).query("UPDATE evidence_recordings SET artifact_path = ?").run(outside)],
    ];
    for (const args of spoiled) expect(await withClip(...args)).toMatchObject({ proof: { clipsVerified: 0, clipRefs: [] }, risks: ["no UI clip for 1 of 1 browser outcome"] });
  });

  test("a second run that disagreed is a risk, next to what failed", async () => {
    const { cards } = await project((store) => {
      store.upsertRun(runRecord({ status: "VERIFIED" }));
      store.saveProof(proof("OUT-A", { details: { evidence: { captured: true, pass2Disagreed: true, recordedRunStatus: "failed_on_replay" } } }));
      store.saveProof(proof("OUT-B", { verdict: "FAIL" }));
    });
    expect(cards[0]).toMatchObject({ proof: { passed: 1, total: 2, pass2Disagreed: true }, risks: ["1 outcome failed", expect.stringContaining("Pass 2 disagreed on 1 outcome"), "no UI clip for 1 of 1 browser outcome"] });
  });

  test("no word of an agent, a command or a person, and no path of this computer", async () => {
    const { cards } = await project((store) => {
      store.upsertRun(runRecord({ status: "WAITING_FOR_HUMAN", problemCode: "repair-gave-up", problemDetail: `--gate outcome:$(${SECRET}) --actor ${SECRET}`, prId: "7", prUrl: `https://bob:${SECRET}@github.com/acme/repo/pull/7`, worktreeDir: `/Users/${SECRET}` }));
      store.saveProof(proof("OUT-A", { details: { stdoutTail: SECRET, stderrTail: SECRET } }));
      store.addSteeringNote({ goalId: GOAL, runId: RUN, groupId: null, actor: SECRET, note: SECRET });
      store.upsertGroup(groupRecord("a", { deliveryProblemCode: SECRET, deliveryProblemDetail: SECRET }));
    });
    const board = { generatedAt: NOW.toISOString(), days: 7, goals: 1, cards, cancelled: 2, olderMerged: 1 };
    for (const text of [JSON.stringify(board), renderGoalBoard(board)]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(sandbox);
    }
    expect(cards[0].risks).toContain("problem: repair-gave-up");
    expect(Object.keys(cards[0]).sort()).toEqual(["badge", "column", "goalId", "groupId", "id", "prRef", "proof", "question", "risks", "status", "updatedAt", "yesCommand"]);
    expect(cards[0].prRef).toEqual({ id: "7", url: null });
    expect(renderGoalBoard(board)).toStartWith("<!-- GENERATED BY sdd goal board (read-only projection; SQLite + .sdd/ remain the source of truth) -->\n");
    expect(renderGoalBoard(board)).toContain("1 older not shown. Cancelled: 2, not shown.");
  });
});

// --- Reading without a trace ------------------------------------------------------------------------------------------

describe("The board only looks", () => {
  const goalNamed = (goalId: string) => initGoalScaffold(dir, { id: goalId, title: SECRET, goal: SECRET, outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
  const sdd = (args: string[], env: Record<string, string> = {}) => {
    const proc = runCommand([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal", ...args, "--root", dir], {
      cwd: dir, env: { ...process.env, HOME: path.join(sandbox, "home"), SDD_GLOBAL_STATE_DIR: path.join(sandbox, "global"), BUN_INSTALL_CACHE_DIR: path.join(sandbox, "bun-cache"), TMPDIR: path.join(sandbox, "tmp"), NO_COLOR: "1", ...env },
    });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  };
  /** Every file but those of Bun itself, with its content. */
  const everything = () => filesIn(sandbox).filter((f) => !/^(?:home\/(?:Library|\.bun)|bun-cache|tmp\/\.?bun)/.test(f)).map((f) => {
    const stat = fs.lstatSync(path.join(sandbox, f));
    return [f, stat.isFile() ? sha256Of(fs.readFileSync(path.join(sandbox, f))) : stat.mode];
  });

  test("while a run writes: nothing is made anywhere, and what it has committed is seen", async () => {
    for (const folder of ["home", "tmp"]) fs.mkdirSync(path.join(sandbox, folder));
    goalNamed(GOAL);
    goalNamed("new");
    goalNamed("broken");
    write("state.sqlite", "no database ".repeat(100), path.dirname(resolveGoalDbPathReadonly(dir, projectId(), "broken")));
    await withStore((store) => {
      store.upsertRun(runRecord({ status: "PLAN_GATE" })); // It is in the -wal file now, because the store is open
      const wal = `${resolveGoalDbPathReadonly(dir, projectId(), GOAL)}-wal`;
      expect(fs.statSync(wal).size).toBeGreaterThan(0);
      const files = everything();
      const { code, out, err } = sdd(["board", "--json"]);
      expect([code, err]).toEqual([0, ""]);
      expect((JSON.parse(out) as { cards: BoardCard[] }).cards.map((c) => [c.id, c.column, c.status])).toEqual([["broken", "needs_you", "UNREADABLE"], [GOAL, "needs_you", "PLAN_GATE"], ["new", "planned", "NOT_STARTED"]]);
      expect(out).not.toContain(SECRET);
      expect(everything()).toEqual(files);
    });
    const files = everything();
    expect(sdd(["board"]).out).toContain("## Needs you (2)");
    expect(everything()).toEqual(files);
  }, SLOW);

  test("what it reads in memory is what SQLite reads, and a -wal file that is damaged or truncated fails closed", async () => {
    await withStore((store) => {
      for (let i = 0; i < 40; i++) store.upsertRun(runRecord({ status: "PR_OPEN", problemDetail: `${i} `.repeat(500) }));
      const strict = () => readGoalStoreSnapshot(dir, projectId(), GOAL, { noTempCopy: true });
      expect(strict()).toEqual(readGoalStoreSnapshot(dir, projectId(), GOAL));
      const wal = `${resolveGoalDbPathReadonly(dir, projectId(), GOAL)}-wal`;
      const bytes = fs.readFileSync(wal);
      // 1. Bad magic
      fs.writeFileSync(wal, Buffer.concat([Buffer.from("garbage!"), bytes.subarray(8)]));
      expect(strict()).toMatchObject({ ok: false, reason: "unreadable", error: expect.stringContaining("-wal") });
      // 2. P0 #4: Partial WAL header (0 < size < 32)
      fs.writeFileSync(wal, bytes.subarray(0, 12));
      expect(strict()).toMatchObject({ ok: false, reason: "unreadable", error: expect.stringContaining("-wal") });
      // 3. P0 #4: Truncated trailing active frame
      fs.writeFileSync(wal, bytes.subarray(0, bytes.length - 17));
      expect(strict()).toMatchObject({ ok: false, reason: "unreadable", error: expect.stringContaining("-wal") });
      // 4. P0 #4: Corrupted payload/checksum in active frame with matching salts
      const corrupted = Buffer.from(bytes);
      corrupted[32 + 24] ^= 0xff;
      fs.writeFileSync(wal, corrupted);
      expect(strict()).toMatchObject({ ok: false, reason: "unreadable", error: expect.stringContaining("-wal") });
      // Board projects unreadable WAL to Needs you (never stale PR_OPEN)
      initGoalScaffold(dir, { id: GOAL, title: "T", goal: "G", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
      expect(buildGoalBoard({ rootDir: dir, projectId: projectId() }).cards).toMatchObject([{ id: GOAL, column: "needs_you", status: "UNREADABLE" }]);
      // 5. Legitimate recycled tail (mismatched frame salts after valid committed frames) still replays cleanly
      const pageSize = bytes.readUInt32BE(8);
      const recycled = Buffer.alloc(24 + pageSize, 0xaa);
      recycled.writeUInt32BE(1, 0);
      recycled.writeUInt32BE((bytes.readUInt32BE(16) ^ 0x12345678) >>> 0, 8);
      recycled.writeUInt32BE((bytes.readUInt32BE(20) ^ 0x87654321) >>> 0, 12);
      fs.writeFileSync(wal, Buffer.concat([bytes, recycled]));
      expect(strict()).toMatchObject({ ok: true });

      fs.writeFileSync(wal, bytes);
      expect(strict()).toMatchObject({ ok: true });
    });
  });

  test("buildGoalBoard with SDD_STATE_DIR unset creates zero temporary files", async () => {
    goalNamed(GOAL);
    await withStore((store) => {
      store.upsertRun(runRecord({ status: "PLAN_GATE" }));
      const openedPaths: string[] = [];
      const origOpenSync = fs.openSync.bind(fs);
      const spy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        openedPaths.push(String(args[0]));
        return origOpenSync(...args);
      });
      try {
        delete process.env.SDD_STATE_DIR;
        const board = buildGoalBoard({ rootDir: dir, projectId: projectId() });
        expect(board.cards).toMatchObject([{ id: GOAL, column: "needs_you", status: "PLAN_GATE" }]);
        const tmpRoot = fs.realpathSync(os.tmpdir());
        const tempOpens = openedPaths.filter((p) => p.includes("sdd-cmd-") || p.startsWith(os.tmpdir()) || p.startsWith(tmpRoot));
        // P0 #3: zero temp files opened in os.tmpdir() (note: dir itself is inside sandbox under os.tmpdir, so exclude dir!)
        const unexpectedTempOpens = tempOpens.filter((p) => !p.startsWith(dir) && !p.startsWith(sandbox));
        expect(unexpectedTempOpens).toEqual([]);
        expect(openedPaths.filter((p) => p.includes("sdd-cmd-"))).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });
  });

  test("--write makes one file for a person, and replaces only its own", async () => {
    goalNamed(GOAL);
    write("notes.md", "mine");
    expect(sdd(["board", "--write", "docs/board.md"])).toMatchObject({ code: 0, out: "Wrote the goal board: docs/board.md\n" });
    expect(fs.readFileSync(path.join(dir, "docs/board.md"), "utf8")).toStartWith(BOARD_MARKER);
    expect(sdd(["board", "--write", "docs/board.md"]).code).toBe(0);
    expect(sdd(["board", "--write", "notes.md"])).toMatchObject({ code: 1, err: expect.stringContaining("left as it is") });
    expect(fs.readFileSync(path.join(dir, "notes.md"), "utf8")).toBe("mine");
    expect(sdd(["board", "--write", "src/board.md"]).code).toBe(1);
    expect(sdd(["board", "--write", "../board.md"]).code).toBe(1);

    fs.rmSync(path.join(sandbox, "global"), { recursive: true, force: true });
    const files = everything();
    expect(sdd(["board", "--write", "agent.md"], { SDD_FACTORY_ROLE: "implementer" })).toMatchObject({ code: 1, err: expect.stringContaining("Not available to you") });
    expect(everything()).toEqual(files);
    expect(sdd(["board"], { SDD_FACTORY_ROLE: "implementer" }).code).toBe(0);
    const board = buildGoalBoard({ rootDir: dir, projectId: projectId(), now: NOW });
    expect(() => writeGoalBoard(dir, "agent.md", board, { SDD_FACTORY_ROLE: "implementer" })).toThrow("Nothing was written");
    expect(everything()).toEqual(files);
  }, SLOW);

  test("its options, and --expect-sha, are read exactly", () => {
    const problems = (flags: Record<string, string | boolean>, ...words: string[]) => findFlagProblems("goal", flags, ["goal", ...words]).join("\n");
    expect(problems({ days: "3", write: "a.md", json: true }, "board")).toBe("");
    expect(problems({ gate: "x" }, "board")).toContain("--gate is not for 'sdd goal board'");
    expect(problems({ write: "a.md" }, "digest")).toContain("only for: sdd goal board");
    expect(problems({ "expect-sha": sha("a"), gate: "gate_open_pr" }, "approve")).toBe("");
    for (const wrong of ["abc1234", "x".repeat(40), sha("a").slice(1)]) expect(problems({ "expect-sha": wrong }, "approve")).toContain("Invalid --expect-sha");
    expect(problems({ "expect-sha": sha("a"), gate: "gate_plan" }, "approve")).toContain("before there is one");
    expect(problems({ "expect-sha": sha("a") }, "resume")).toContain("only for: sdd goal approve");
    expect(readGoalFlags({ "expect-sha": "A".repeat(40) }).expectSha).toBe(sha("a"));
  });
});

// --- In the dashboard -------------------------------------------------------------------------------------------------

describe("The board in the dashboard", () => {
  const prUrl = "https://github.com/acme/private-repo/pull/7";
  const waiting = (now = NOW) => withStore((store) => {
    store.upsertRun(runRecord({ status: "WAITING_FOR_HUMAN", deliveryMode: "mode_a_prs", deliveryPhase: "groups_active", problemCode: null }));
    store.upsertGroup(groupRecord("a", { deliveryPhase: "verified_ready" }));
    store.upsertGroup(groupRecord("b", { deliveryPhase: "pr_open", prId: "7", prUrl }));
    store.recordApproval({ goalId: GOAL, runId: RUN, gateId: "gate_open_pr", groupId: "a", candidateSha: sha("c"), planRevision: 1, specSha: "spec", verificationPlanSha: "checks", executionPlanSha: "plan", verifiedBaseSha: sha("0"), actor: "lead", ttlHours: 24 });
  }, GOAL, () => now);
  const scaffold = () => initGoalScaffold(dir, { id: GOAL, title: "T", goal: "G", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });

  test("an approval that ends changes it, although no file does", async () => {
    scaffold();
    await waiting();
    const columnAt = (hours: number) => (collectWorkspaceGoalsReadonly(dir, { nowMs: NOW.getTime() + hours * 3_600_000 })[0].board as BoardCard[]).find((c) => c.groupId === "a")!.column;
    expect([columnAt(0), columnAt(0.5), columnAt(23.9), columnAt(24), columnAt(25)]).toEqual(["proving", "proving", "proving", "needs_you", "needs_you"]);
  });

  test("a file for others has where each card is, and how much of it is proven", async () => {
    scaffold();
    await waiting(new Date());
    const own = buildFactoryUiSnapshot(dir).goals[0].board as BoardCard[];
    expect(own.find((c) => c.groupId === "b")).toMatchObject({ prRef: { url: prUrl }, yesCommand: "sdd goal resume g" });
    const { snapshot, outPath } = exportFactoryUiSnapshot(dir, path.join(sandbox, "out.html"));
    expect(snapshot.goals[0].board).toEqual([
      { id: "g/a", column: "proving", badge: "approved, goes on with the next resume", passedCount: 0, totalCount: 0, clipsVerified: 0, browserTotal: 0, riskCount: 1 }, { id: "g/b", column: "needs_you", badge: "pull request is open", passedCount: 0, totalCount: 0, clipsVerified: 0, browserTotal: 0, riskCount: 1 },
    ]);
    const html = fs.readFileSync(outPath, "utf8");
    for (const word of ["private-repo", "sdd goal resume g", "yesCommand\":", "clipRefs\":"]) expect(html).not.toContain(word);
  });

  test("the tab shows decisions and counts, made of elements and texts only", async () => {
    const script = fs.readFileSync(path.join(REPO_ROOT, "assets/factory-ui/modules/goals.js"), "utf8");
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|\bstyle\b\s*[:=]|setAttribute/);
    expect(fs.readFileSync(path.join(REPO_ROOT, "assets/factory-ui/index.html"), "utf8")).toContain('id="tab-goals-needs-you"');
    scaffold();
    await waiting(new Date());
    type Node = { tag: string; attrs: Record<string, unknown>; children: Array<Node | string> };
    const el = (tag: string, attrs: Record<string, unknown> | null, children: Array<Node | string | null> = []): Node => ({ tag, attrs: attrs ?? {}, children: children.filter((child) => child !== null) });
    const all = (node: Node | string): Node[] => (typeof node === "string" ? [] : [node, ...node.children.flatMap(all)]);
    const textIn = (node: Node | string): string => (typeof node === "string" ? node : [node.attrs.text, ...node.children.map(textIn)].filter(Boolean).join("\n"));
    const draw = (snap: unknown): Node => {
      const cards: Node[] = [];
      const window = {} as { SddUiModules: { renderGoalsPanel: (panel: unknown, snap: unknown, helpers: unknown) => void } };
      new Function("window", "URL", script)(window, URL);
      window.SddUiModules.renderGoalsPanel({ appendChild: (child: Node) => cards.push(child) }, snap, { el, clear: () => {}, copyCmdBox: (text: string) => el("code", { text }), fmtMs: String });
      return cards.find((card) => textIn(card).startsWith("Needs you"))!;
    };
    const snapshot = buildFactoryUiSnapshot(dir);
    const own = draw(snapshot);
    for (const said of ["Needs you (1)", "1\nProving", "0\nMerged", "g/b", "Merge the pull request? Then resume.", "sdd goal resume g", "Risk: "]) expect(textIn(own)).toContain(said);
    expect(all(own).filter((n) => n.tag === "a").map((n) => n.attrs.href)).toEqual([prUrl]);
    const shared = draw(exportFactoryUiSnapshot(dir, path.join(sandbox, "out.html")).snapshot);
    expect(textIn(shared)).toContain("Risks: 1");
    expect(all(shared).filter((n) => n.tag === "a" || n.tag === "code")).toEqual([]);
  });
});
