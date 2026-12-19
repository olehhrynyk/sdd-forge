import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRepoStateDir } from "../src/factory/concurrency.ts";
import { evaluateLiveRunStaleness, LiveRunTracker, readLiveRuns } from "../src/factory/live-state.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { runWatchedSubprocess } from "../src/factory/watchdog.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

function makeTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  return dir;
}

describe("IMP-018: Live In-Flight Worker Telemetry & Watchdog Heartbeats", () => {
  test("per-run live-state files isolate parallel runs and verify runId ownership on cleanup", () => {
    const repo = makeTempGitRepo("sdd-live-state-");
    try {
      const t1 = new LiveRunTracker(repo, {
        runId: "run-alpha",
        projectId: "demo-prod",
        initiativeId: "init-a",
        driver: "claude-cli",
        currentStage: "implementation",
      });
      const t2 = new LiveRunTracker(repo, {
        runId: "run-beta",
        projectId: "demo-prod",
        initiativeId: "init-a",
        driver: "codex-cli",
        currentStage: "validation",
      });

      t1.registerWorker({
        workerKey: "implementer:T-01#1",
        step: 3,
        action: "implementation",
        role: "implementer",
        model: "claude-sonnet-4-6",
        driver: "claude-cli",
        taskId: "T-01",
        timeoutMs: 600_000,
        silenceTimeoutMs: 180_000,
      });
      t2.registerWorker({
        workerKey: "reviewer:validation#1",
        step: 4,
        action: "validation",
        role: "reviewer_standards",
        model: "codex",
        driver: "codex-cli",
        timeoutMs: 600_000,
      });

      const activeBoth = readLiveRuns(repo);
      expect(activeBoth.length).toBe(2);
      expect(activeBoth.map((r) => r.runId).sort()).toEqual(["run-alpha", "run-beta"]);

      // Finalizing run-alpha must NEVER remove run-beta
      t1.finalize();
      const remaining = readLiveRuns(repo);
      expect(remaining.length).toBe(1);
      expect(remaining[0].runId).toBe("run-beta");

      // Record real worker activity vs orchestrator heartbeat distinctly
      const beforeAct = remaining[0].activeWorkers["reviewer:validation#1"].lastWorkerActivityAt;
      const futureMs = Date.now() + 5_000;
      t2.recordWorkerActivity("reviewer:validation#1", futureMs);
      const afterAct = readLiveRuns(repo)[0].activeWorkers["reviewer:validation#1"];
      expect(afterAct.lastWorkerActivityAt).not.toBe(beforeAct);
      expect(Date.parse(afterAct.lastWorkerActivityAt)).toBe(futureMs);

      t2.finalize();
      expect(readLiveRuns(repo).length).toBe(0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("filters dead-PID and TTL-expired live-state records cleanly", () => {
    const repo = makeTempGitRepo("sdd-live-stale-");
    try {
      const liveDir = path.join(resolveRepoStateDir(repo), "live");
      fs.mkdirSync(liveDir, { recursive: true });
      const oldIso = new Date(Date.now() - 3_600_000).toISOString();

      // Dead PID on same host
      fs.writeFileSync(
        path.join(liveDir, "dead-run.json"),
        JSON.stringify({
          runId: "dead-run",
          projectId: "p1",
          driver: "claude-cli",
          pid: 999_999,
          host: os.hostname(),
          status: "running",
          currentStage: "implementation",
          startedAt: oldIso,
          updatedAt: new Date().toISOString(),
          activeWorkers: {},
        }),
        "utf8",
      );

      // Alive PID (current process) but TTL expired
      fs.writeFileSync(
        path.join(liveDir, "expired-run.json"),
        JSON.stringify({
          runId: "expired-run",
          projectId: "p1",
          driver: "codex-cli",
          pid: process.pid,
          host: os.hostname(),
          status: "running",
          currentStage: "implementation",
          startedAt: oldIso,
          updatedAt: oldIso,
          activeWorkers: {},
        }),
        "utf8",
      );

      expect(readLiveRuns(repo).length).toBe(0);
      const withStale = readLiveRuns(repo, { includeStale: true });
      expect(withStale.length).toBe(2);
      expect(withStale.every((r) => r.stale)).toBe(true);
      expect(evaluateLiveRunStaleness(withStale[0]).stale).toBe(true);

      // Prune dead PID files on demand
      readLiveRuns(repo, { pruneDead: true });
      expect(fs.existsSync(path.join(liveDir, "dead-run.json"))).toBe(false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("runWatchedSubprocess invokes throttled onActivity on stdout chunks and SDD_ACTIVITY_FILE touches", async () => {
    const callbacks: Array<{ lastActivityEpochMs: number; elapsedMs: number }> = [];
    const res = await runWatchedSubprocess(
      ["sh", "-c", 'echo start; sleep 0.08; printf "x" >> "$SDD_ACTIVITY_FILE"; sleep 0.08; echo end'],
      {
        cwd: process.cwd(),
        timeoutMs: 3_000,
        silenceTimeoutMs: 0,
        activityCallbackIntervalMs: 50,
        pollIntervalMs: 30,
        progressIntervalMs: 0,
        label: "test-on-activity",
        onActivity: (snap) => callbacks.push(snap),
      },
    );

    expect(res.exitCode).toBe(0);
    expect(callbacks.length).toBeGreaterThanOrEqual(2);
    expect(callbacks[callbacks.length - 1].lastActivityEpochMs).toBeGreaterThanOrEqual(callbacks[0].lastActivityEpochMs);
  });

  test("orchestrator exposes live in-flight worker mid-dispatch and cleans up in finally", async () => {
    const tmp = createTempStarterRepo("sdd-live-orch-");
    try {
      Bun.spawnSync(["git", "init", "-q"], { cwd: tmp });
      Bun.spawnSync(["git", "add", "-A"], { cwd: tmp });
      Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=t@t.local", "commit", "-qm", "init"], { cwd: tmp });

      let seenInFlightCount = 0;
      let seenRole = "";
      await runFactory({
        rootDir: tmp,
        driverId: "mock",
        autonomous: true,
        enforceStageGatekeepers: false,
        verifyOutputFilesOnDisk: false,
        maxSteps: 3,
        mockHandler: async (brief) => {
          const live = readLiveRuns(tmp);
          seenInFlightCount = live.length;
          const workers = live[0] ? Object.values(live[0].activeWorkers) : [];
          seenRole = workers[0]?.role ?? "";
          brief.onActivity?.({ lastActivityEpochMs: Date.now(), elapsedMs: 5 });
          return { ok: true, summary: "done", durationMs: 5 };
        },
      });

      expect(seenInFlightCount).toBe(1);
      expect(seenRole.length).toBeGreaterThan(0);
      // Cleaned up automatically in runFactory finally
      expect(readLiveRuns(tmp).length).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
