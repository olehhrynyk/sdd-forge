import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAllEmittedFiles } from "../src/compiler.ts";
import { buildFactoryRetro, classifyWorkerFailure } from "../src/factory/reliability.ts";
import { formatWatchdogTimeoutError, runWatchedSubprocess } from "../src/factory/watchdog.ts";
import { loadProject } from "../src/loader.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");
const EXAMPLE_PRODUCT = path.join(WORKSPACE_ROOT, "data-products/commerce/customer-orders");

describe("IMP-015: Activity-Aware Silence Watchdog & SIGKILL Escalation", () => {
  test("terminates silently hung subprocess at silenceTimeoutMs with timeoutKind='silence'", async () => {
    const res = await runWatchedSubprocess(["sh", "-c", "sleep 5"], {
      cwd: WORKSPACE_ROOT,
      timeoutMs: 4_000,
      silenceTimeoutMs: 180,
      killGraceMs: 100,
      drainTimeoutMs: 100,
      pollIntervalMs: 30,
      progressIntervalMs: 0,
      label: "test-silent",
    });

    expect(res.timedOut).toBe(true);
    expect(res.timeoutKind).toBe("silence");
    expect(res.exitCode).toBe(124);
    expect(res.durationMs).toBeLessThan(2_000);
    expect(formatWatchdogTimeoutError("codex-cli", res, 4_000, 180)).toContain("[silence_timeout]");
  });

  test("keeps active subprocess alive past silenceTimeoutMs when emitting periodic stdout", async () => {
    const res = await runWatchedSubprocess(
      ["sh", "-c", "for i in 1 2 3 4; do echo tick-$i; sleep 0.08; done"],
      {
        cwd: WORKSPACE_ROOT,
        timeoutMs: 3_000,
        silenceTimeoutMs: 220,
        killGraceMs: 100,
        pollIntervalMs: 30,
        progressIntervalMs: 0,
        label: "test-active-stdout",
      },
    );

    expect(res.timedOut).toBe(false);
    expect(res.timeoutKind).toBeUndefined();
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("tick-4");
  });

  test("keeps silent-stdout subprocess alive when touching SDD_ACTIVITY_FILE", async () => {
    const res = await runWatchedSubprocess(
      [
        "sh",
        "-c",
        'for i in 1 2 3 4; do printf "x" >> "$SDD_ACTIVITY_FILE"; sleep 0.08; done; echo done',
      ],
      {
        cwd: WORKSPACE_ROOT,
        timeoutMs: 3_000,
        silenceTimeoutMs: 220,
        killGraceMs: 100,
        pollIntervalMs: 30,
        progressIntervalMs: 0,
        label: "test-heartbeat-file",
      },
    );

    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("done");
  });

  test("escalates SIGTERM-trapping process to SIGKILL within killGraceMs", async () => {
    const res = await runWatchedSubprocess(
      ["sh", "-c", 'trap "" TERM; echo trapped; sleep 10'],
      {
        cwd: WORKSPACE_ROOT,
        timeoutMs: 250,
        silenceTimeoutMs: 0,
        killGraceMs: 100,
        drainTimeoutMs: 100,
        progressIntervalMs: 0,
        label: "test-sigterm-trap",
      },
    );

    expect(res.timedOut).toBe(true);
    expect(res.timeoutKind).toBe("wall");
    expect(res.exitCode).toBe(124);
    expect(res.durationMs).toBeLessThan(2_000);
    expect(formatWatchdogTimeoutError("claude-cli", res, 250)).toContain("[wall_timeout]");
  });

  test("does not hang on orphaned grandchild holding stdout FD open after parent exits/timeout", async () => {
    const res = await runWatchedSubprocess(
      ["sh", "-c", "(sleep 3) & echo parent-exiting; exit 0"],
      {
        cwd: WORKSPACE_ROOT,
        timeoutMs: 4_000,
        silenceTimeoutMs: 0,
        drainTimeoutMs: 150,
        progressIntervalMs: 0,
        label: "test-grandchild-fd",
      },
    );

    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    // Parent returns bounded by drain guard rather than waiting full 3s for grandchild
    expect(res.durationMs).toBeLessThan(2_500);
  });

  test("silenceTimeoutMs=0 disables silence kill and lets quiet process complete before hard wall cap", async () => {
    const res = await runWatchedSubprocess(["sh", "-c", "sleep 0.2; echo finished-quietly"], {
      cwd: WORKSPACE_ROOT,
      timeoutMs: 3_000,
      silenceTimeoutMs: 0,
      progressIntervalMs: 0,
      label: "test-silence-disabled",
    });

    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("finished-quietly");
  });

  test("a used-up plan or credit is not a defect to fix in the code", () => {
    for (const message of [
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 7:57 PM.",
      "Claude AI usage limit reached|1797960000",
      "You've hit your weekly limit · resets 3pm",
      "Credit balance is too low",
      "429 Too Many Requests",
    ]) {
      expect(classifyWorkerFailure(message, 1)).toBe("environment");
    }
    expect(classifyWorkerFailure("expected -550 but got -450", 1)).toBe("defect");
  });

  test("classifyWorkerFailure and buildFactoryRetro separate silence_timeout vs wall_timeout", () => {
    expect(classifyWorkerFailure("[silence_timeout] codex-cli produced no activity for 180s", 124, true)).toBe("timeout");
    expect(classifyWorkerFailure("[wall_timeout] claude-cli timed out after 600s", 124, true)).toBe("timeout");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-watchdog-retro-"));
    try {
      fs.cpSync(EXAMPLE_PRODUCT, tmp, { recursive: true });
      const auditDir = path.join(tmp, ".sdd/audit");
      fs.mkdirSync(auditDir, { recursive: true });
      fs.writeFileSync(
        path.join(auditDir, "factory-timeline-wd.json"),
        JSON.stringify(
          {
            runId: "wd-test",
            timeline: [
              {
                timestamp: new Date().toISOString(),
                step: 1,
                action: "WAVE_1_TASK",
                role: "implementer",
                model: "codex",
                verdict: "FAIL",
                durationMs: 180_000,
                timeoutKind: "silence",
                lastActivityAgoMs: 180_000,
                summary: "[silence_timeout] codex-cli produced no activity for 180s",
              },
              {
                timestamp: new Date().toISOString(),
                step: 2,
                action: "WAVE_2_TASK",
                role: "implementer",
                model: "claude",
                verdict: "FAIL",
                durationMs: 600_000,
                timeoutKind: "wall",
                lastActivityAgoMs: 2_000,
                summary: "[wall_timeout] claude-cli timed out after 600s",
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );
      const proj = loadProject(EXAMPLE_PRODUCT);
      const retro = buildFactoryRetro(tmp, proj);
      expect(retro.timeoutBreakdown.silence).toBe(1);
      expect(retro.timeoutBreakdown.wall).toBe(1);
      expect(retro.recommendations.some((r) => r.includes("silence timeout"))).toBe(true);
      expect(retro.recommendations.some((r) => r.includes("wall timeout"))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("compiled PreToolUse hook touches SDD_ACTIVITY_FILE only when env var is set", () => {
    const proj = loadProject(EXAMPLE_PRODUCT);
    const emitted = buildAllEmittedFiles(proj, { runtimes: ["claude-code"] });
    const hookFile = emitted.find((f) => f.relativePath.endsWith("sdd-pre-tool-use.sh"));
    expect(hookFile).toBeDefined();
    expect(hookFile!.content).toContain("SDD_ACTIVITY_FILE");
    expect(hookFile!.content).toContain('if [ -n "${SDD_ACTIVITY_FILE:-}" ]');
  });
});
