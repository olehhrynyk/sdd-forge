import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBlackBoxQa } from "../src/black-box-qa.ts";
import { clampFiniteInt, runFactory } from "../src/factory/orchestrator.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { callMcpToolSync } from "../src/mcp-client.ts";
import { runQaCli } from "../src/qa-cli.ts";
import {
  createEvidenceQuotaState,
  ensureSelfGitignoredEvidenceDir,
  preparePlaywrightRecordingInvocation,
  promotePlaywrightArtifacts,
  pruneEvidenceDirectory,
  renderOfflineEvidenceReplayHtml,
  renderRedactedAsciicastV2,
} from "../src/qa-evidence.ts";
import { readSanitizedQaFindingsReport, sanitizeQaArtifacts } from "../src/qa-findings.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFactoryRepo(overrides?: Record<string, unknown>): string {
  const dir = createTempStarterRepo("sdd-ev-retry-");
  tempDirs.push(dir);
  const proj = loadProject(dir);
  proj.config.factory = {
    ...(proj.config.factory ?? {}),
    driver: "mock",
    worktree_isolation: false,
    max_fix_cycles: 3,
    verify_fix_cycles: 2,
    max_total_fix_cycles: 6,
    vcs: { provider: "disabled" },
    ...(overrides ?? {}),
  };
  fs.writeFileSync(path.join(dir, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");
  return dir;
}

function makeSyntheticToken(): string {
  return ["gh", "p_", "1234567890abcdef1234567890abcdef1234"].join("");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Cross-Platform Failure Video/Replay Recording & Factory Retry Hardening", () => {
  test("1. Built-in .cast & CSP-safe replay.html scrub secrets/PII, escape HTML, and self-gitignore evidence/ against git add -A", () => {
    const token = makeSyntheticToken();
    const syntheticEmail = ["alice", ".", "ops", "@", "example.com"].join("");
    const xssPayload = `</script><img src=x onerror=alert(1)> token=${token} email=${syntheticEmail}`;

    const cast = renderRedactedAsciicastV2({
      title: `QA Bug with ${token}`,
      events: [{ tMs: 120, kind: "error", label: "HTTP 500", detail: xssPayload }],
    });
    const castLines = cast.trim().split("\n");
    expect(castLines.length).toBe(2);
    const header = JSON.parse(castLines[0]!);
    expect(header.version).toBe(2);
    expect(cast).not.toContain(token);
    expect(cast).not.toContain(syntheticEmail);
    expect(cast).toContain("[REDACTED:");

    const html = renderOfflineEvidenceReplayHtml({
      title: `Replay <script>alert(1)</script> ${token}`,
      subtitle: `Contact ${syntheticEmail}`,
      events: [{ tMs: 250, kind: "error", label: "Assertion failed", detail: xssPayload }],
    });
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain(token);
    expect(html).not.toContain(syntheticEmail);
    // Inline script payload escapes `<` as `\u003c` and HTML title escapes `<script>`
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("</script><img");
    expect(html).toContain("\\u003c/script\\u003e");

    // Verify self-gitignored evidence directory prevents `git add -A` from staging any evidence
    const repoDir = makeTempDir("sdd-ev-git-");
    const initProc = Bun.spawnSync(["git", "init", "-q"], { cwd: repoDir });
    expect(initProc.exitCode).toBe(0);

    const reportRoot = path.join(repoDir, ".qa-reports");
    const evidenceDir = ensureSelfGitignoredEvidenceDir(reportRoot);
    expect(fs.readFileSync(path.join(evidenceDir, ".gitignore"), "utf8")).toContain("*");

    // What is in `.pending` can be a recording of another run, so only a caller that owns the whole folder empties it
    const stalePending = path.join(evidenceDir, ".pending", "crashed-run");
    fs.mkdirSync(stalePending, { recursive: true });
    fs.writeFileSync(path.join(stalePending, "leftover.webm"), "junk", "utf8");
    ensureSelfGitignoredEvidenceDir(reportRoot);
    expect(fs.existsSync(stalePending)).toBe(true);
    ensureSelfGitignoredEvidenceDir(reportRoot, { cleanPending: true });
    expect(fs.existsSync(stalePending)).toBe(false);

    // Write sample evidence + normal file, then `git add -A`
    const runEvidenceDir = path.join(evidenceDir, "run-1", "QA-001");
    fs.mkdirSync(runEvidenceDir, { recursive: true });
    fs.writeFileSync(path.join(runEvidenceDir, "replay.html"), html, "utf8");
    fs.writeFileSync(path.join(runEvidenceDir, "video-1.webm"), "fake-webm-bytes", "utf8");
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo\n", "utf8");

    const addProc = Bun.spawnSync(["git", "add", "-A"], { cwd: repoDir });
    expect(addProc.exitCode).toBe(0);
    const stagedProc = Bun.spawnSync(["git", "diff", "--cached", "--name-only"], { cwd: repoDir, stdout: "pipe" });
    const staged = new TextDecoder().decode(stagedProc.stdout).trim().split("\n").filter(Boolean);
    expect(staged).toEqual(["README.md"]);
  });

  test("2. CLI-only gating refuses --record-video/--record-trace outside local|disposable and ignores repo qa-target.yaml opt-in", async () => {
    const repoDir = makeTempDir("sdd-ev-cli-");
    fs.writeFileSync(
      path.join(repoDir, "qa-target.yaml"),
      [
        'version: "1.0.0"',
        "environment: local",
        "record_video: true",
        "record_trace: true",
        "surfaces: {}",
      ].join("\n"),
      "utf8",
    );

    // Refused without explicit --env local|disposable
    const exitNoEnv = await runQaCli(["run", "--root", repoDir, "--record-video"]);
    expect(exitNoEnv).toBe(1);

    // Refused on production even with explicit --env
    const exitProd = await runQaCli(["run", "--root", repoDir, "--record-trace", "--env", "production"]);
    expect(exitProd).toBe(1);

    // Strict boolean false disables recording and succeeds cleanly
    const exitFalse = await runQaCli(["run", "--root", repoDir, "--config", "qa-target.yaml", "--record-video=false"]);
    expect(exitFalse).toBe(0);

    // Repo config `record_video: true` / `record_trace: true` MUST be ignored with security_fence notice
    const res = await runBlackBoxQa({
      targetRoot: repoDir,
      configPath: "qa-target.yaml",
    });
    expect(
      res.report.skippedSurfaces.some(
        (s) =>
          s.adapter === "security_fence" &&
          s.reason.includes("record_video") &&
          s.reason.includes("record_trace"),
      ),
    ).toBe(true);
    expect(res.report.evidencePolicy).toBeUndefined();
    expect(fs.existsSync(path.join(repoDir, ".qa-reports", "evidence"))).toBe(false);
  });

  test("3. Retain-on-failure records redacted .cast + replay.html ONLY for 2/2 verified findings (never passing or 1/2 flaky) and prunes old runs", async () => {
    const token = makeSyntheticToken();
    const syntheticEmail = ["qa", ".", "victim", "@", "example.org"].join("");
    let flakyCalls = 0;

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/ok") {
          return Response.json({ status: "ok" }, { status: 200 });
        }
        if (url.pathname === "/flaky") {
          flakyCalls++;
          if (flakyCalls === 1) {
            return new Response("transient hiccup", { status: 500 });
          }
          return Response.json({ status: "recovered" }, { status: 200 });
        }
        if (url.pathname === "/broken") {
          return new Response(`Crash leak token=${token} email=${syntheticEmail}`, { status: 500 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const repoDir = makeTempDir("sdd-ev-e2e-");
      fs.writeFileSync(
        path.join(repoDir, "qa-target.yaml"),
        [
          'version: "1.0.0"',
          "environment: local",
          "min_repro_runs: 2",
          "surfaces:",
          "  api:",
          `    base_url: http://127.0.0.1:${server.port}`,
          "    routes:",
          '      - name: "Healthy route"',
          "        method: GET",
          "        path: /ok",
          "        expected_status: 200",
          '      - name: "Flaky route"',
          "        method: GET",
          "        path: /flaky",
          "        expected_status: 200",
          '      - name: "Broken route"',
          "        method: GET",
          "        path: /broken",
          "        expected_status: 200",
        ].join("\n"),
        "utf8",
      );

      const res = await runBlackBoxQa({
        targetRoot: repoDir,
        configPath: "qa-target.yaml",
        explicitEnvironment: "local",
        recordTrace: true,
      });

      expect(res.report.evidencePolicy?.recorded).toBe(true);
      expect(res.report.evidencePolicy?.disclaimer).toContain("self-gitignored");

      const flakyFinding = res.report.findings.find((f) => f.target.includes("/flaky"));
      expect(flakyFinding?.status).toBe("flaky");
      expect(flakyFinding?.artifacts ?? []).toHaveLength(0);

      const verifiedFinding = res.report.findings.find((f) => f.target.includes("/broken"));
      expect(verifiedFinding?.status).toBe("verified");
      expect(verifiedFinding?.artifacts?.length).toBe(2);

      const kinds = (verifiedFinding?.artifacts ?? []).map((a) => a.kind).sort();
      expect(kinds).toEqual(["cast", "html-replay"]);

      const reportRoot = path.dirname(res.jsonPath!);
      for (const art of verifiedFinding!.artifacts!) {
        expect(art.path.startsWith("evidence/")).toBe(true);
        expect(art.redaction).toBe("text-redacted");
        const abs = path.join(reportRoot, art.path);
        expect(fs.existsSync(abs)).toBe(true);
        const raw = fs.readFileSync(abs, "utf8");
        expect(raw).not.toContain(token);
        expect(raw).not.toContain(syntheticEmail);
      }

      // Pending scratch directory cleaned up and markdown lists artifacts
      expect(fs.existsSync(path.join(reportRoot, "evidence", ".pending"))).toBe(false);
      const mdText = fs.readFileSync(res.mdPath!, "utf8");
      expect(mdText).toContain("Recorded Failure Artifacts");
      expect(mdText).toContain("replay.html");

      // Verify run retention pruning keeps only latest `maxRuns`
      const evidenceRoot = path.join(reportRoot, "evidence");
      for (let i = 1; i <= 7; i++) {
        const d = path.join(evidenceRoot, `2026-01-0${i}-run`);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, "repro.cast"), "payload", "utf8");
        const t = new Date(Date.UTC(2026, 0, i));
        fs.utimesSync(d, t, t);
      }
      const pruned = pruneEvidenceDirectory(evidenceRoot, { maxRuns: 3 });
      expect(pruned.prunedRuns.length).toBeGreaterThanOrEqual(4);
      const remainingDirs = fs
        .readdirSync(evidenceRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."));
      expect(remainingDirs.length).toBe(3);
    } finally {
      server.stop(true);
    }
  });

  test("4. Playwright recording wrapper, symlink-safe promotion, and read-only MCP artifact metadata confinement", () => {
    const repoDir = makeTempDir("sdd-ev-pw-");
    const reportRoot = path.join(repoDir, ".qa-reports");
    const pendingDir = path.join(reportRoot, "evidence", ".pending", "pw-1");
    const specAbs = path.join(repoDir, "tests", "smoke.spec.ts");
    fs.mkdirSync(path.dirname(specAbs), { recursive: true });
    fs.writeFileSync(specAbs, "// fake spec\n", "utf8");

    // Trace-only invocation uses --trace=retain-on-failure without wrapper config
    const traceArgs = preparePlaywrightRecordingInvocation("/usr/bin/playwright", specAbs, pendingDir, {
      recordTrace: true,
      recordVideo: false,
    });
    expect(traceArgs).toContain("--retries=0");
    expect(traceArgs).toContain("--trace=retain-on-failure");
    expect(traceArgs.some((a) => a.startsWith("--config="))).toBe(false);

    // Video invocation writes isolated wrapper config enabling video: "retain-on-failure"
    const videoArgs = preparePlaywrightRecordingInvocation("/usr/bin/playwright", specAbs, pendingDir, {
      recordTrace: false,
      recordVideo: true,
    });
    const cfgFlag = videoArgs.find((a) => a.startsWith("--config="));
    expect(cfgFlag).toBeTruthy();
    const cfgPath = cfgFlag!.slice("--config=".length);
    const cfgBody = fs.readFileSync(cfgPath, "utf8");
    expect(cfgBody).toContain('video: "retain-on-failure"');
    expect(cfgBody).toContain('trace: "retain-on-failure"');

    // Simulate Playwright output: trace.zip + video.webm + a malicious symlink
    const testOutSub = path.join(pendingDir, "smoke-chromium");
    fs.mkdirSync(testOutSub, { recursive: true });
    fs.writeFileSync(path.join(testOutSub, "trace.zip"), "PK\x03\x04fake-trace", "utf8");
    fs.writeFileSync(path.join(testOutSub, "video.webm"), "fake-webm-video-payload", "utf8");
    const outsideSecret = path.join(repoDir, "secret.zip");
    fs.writeFileSync(outsideSecret, "DO_NOT_PROMOTE", "utf8");
    fs.symlinkSync(outsideSecret, path.join(testOutSub, "evil-link.zip"));

    const quota = createEvidenceQuotaState();
    const promoted = promotePlaywrightArtifacts(reportRoot, pendingDir, "run-pw", "QA-001", quota);
    expect(promoted.length).toBe(2);
    expect(promoted.map((a) => a.kind).sort()).toEqual(["playwright-trace", "playwright-video"]);
    expect(promoted.every((a) => a.redaction === "unredactable-pixels")).toBe(true);
    expect(promoted.every((a) => a.path.startsWith("evidence/run-pw/QA-001/"))).toBe(true);
    // Pending dir is deleted immediately after promotion
    expect(fs.existsSync(pendingDir)).toBe(false);

    // Sanitizer strips path traversal / absolute / unknown-kind artifacts
    const sanitized = sanitizeQaArtifacts([
      ...promoted,
      {
        kind: "playwright-video",
        path: "../secret.zip",
        bytes: 14,
        sha256: "abc",
        tool: "evil",
        redaction: "unredactable-pixels",
      },
      {
        kind: "playwright-trace",
        path: "/etc/passwd",
        bytes: 10,
        sha256: "def",
        tool: "evil",
        redaction: "unredactable-pixels",
      },
    ]);
    expect(sanitized.length).toBe(2);

    // Write a tampered qa-findings.json and verify read-only MCP returns only sanitized metadata (never traversal or raw bytes)
    const reportPath = path.join(reportRoot, "qa-findings.json");
    fs.writeFileSync(
      reportPath,
      JSON.stringify(
        {
          schemaVersion: "1.1.0",
          generatedAt: new Date().toISOString(),
          targetRoot: repoDir,
          environment: "local",
          minReproRuns: 2,
          surfacesExecuted: ["ui"],
          skippedSurfaces: [],
          summary: { total: 1, verified: 1, flaky: 0, blocking: 1, bySeverity: { critical: 0, high: 1, medium: 0, low: 0 } },
          findings: [
            {
              id: "QA-001",
              fingerprint: "fp-pw-1",
              status: "verified",
              severity: "high",
              surface: "ui",
              adapter: "playwright",
              failureClass: "assertion_error",
              title: "Playwright smoke spec failed",
              target: "tests/smoke.spec.ts",
              expected: "exit 0",
              actual: "exit 1",
              reproRuns: 2,
              reproPassed: 0,
              occurrences: 1,
              repro: { kind: "ui", summary: "Run playwright smoke spec" },
              evidence: ["1 failed"],
              artifacts: [
                ...promoted,
                {
                  kind: "playwright-video",
                  path: "../../etc/passwd",
                  bytes: 99,
                  sha256: "bad",
                  tool: "tampered",
                  redaction: "unredactable-pixels",
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const diskSanitized = readSanitizedQaFindingsReport(reportPath);
    expect(diskSanitized.findings[0]?.artifacts?.length).toBe(2);

    const mcpScript = path.resolve(import.meta.dir, "../scripts/mcp/qa-findings-mcp.ts");
    const mcpRepro = callMcpToolSync(
      {
        command: process.execPath,
        args: [mcpScript, "--report", reportPath],
        cwd: repoDir,
      },
      "qa_get_repro",
      { id: "QA-001" },
    );
    expect(mcpRepro.isError).toBe(false);
    const parsedRepro = (mcpRepro.json ?? JSON.parse(mcpRepro.text || "{}")) as { artifacts?: unknown[] };
    expect(parsedRepro.artifacts?.length).toBe(2);
    expect(JSON.stringify(parsedRepro)).not.toContain("etc/passwd");
    expect(JSON.stringify(parsedRepro)).not.toContain("fake-webm-video-payload");
  });

  test("5. Factory retry hardening clamps malformed config, bounds Stage 6 runtime_verify repairs, enforces max_total_fix_cycles, and writes STALLED failure replay", async () => {
    // 5a. Finite integer clamping guards against NaN / Infinity / negatives / out-of-range YAML
    expect(clampFiniteInt(Number.NaN, 2, 0, 5)).toBe(2);
    expect(clampFiniteInt(Number.POSITIVE_INFINITY, 2, 0, 5)).toBe(2);
    expect(clampFiniteInt(Number.NEGATIVE_INFINITY, 8, 1, 50)).toBe(8);
    expect(clampFiniteInt(-4, 2, 0, 5)).toBe(0);
    expect(clampFiniteInt(999, 2, 0, 5)).toBe(5);
    expect(clampFiniteInt(2.9, 1, 0, 5)).toBe(2);

    // 5b. Bounded Stage 6 runtime_verify repair loop recovers on retry when implementer fixes defect
    const recoverDir = makeFactoryRepo({ verify_fix_cycles: 2, max_total_fix_cycles: 5 });
    const recoverProj = loadProject(recoverDir);
    recoverProj.context.stage.current = "runtime_verify";
    recoverProj.context.stage.status = "in_progress";
    persistContext(recoverDir, recoverProj.context);

    let verifyCalls = 0;
    let fixCalls = 0;
    const recoverDriver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        if (brief.stage === "runtime_verify") {
          verifyCalls++;
          if (verifyCalls === 1) {
            return { ok: false, summary: "Assertion failed on /orders status 500", error: "HTTP 500", durationMs: 5 };
          }
          return { ok: true, summary: "All runtime assertions passed", durationMs: 5 };
        }
        if (brief.stage === "fix_cycle") {
          fixCalls++;
          fs.writeFileSync(path.join(recoverDir, "fixed-marker.txt"), "patched\n", "utf8");
          return { ok: true, summary: "Patched /orders handler", durationMs: 5 };
        }
        return { ok: true, summary: "ok", durationMs: 5 };
      },
    };

    const recoverRes = await runFactory({
      rootDir: recoverDir,
      driver: recoverDriver,
      driverId: "mock",
      enforceStageGatekeepers: false,
      enforceDiffScope: false,
      detectStalls: true,
    });
    expect(verifyCalls).toBe(2);
    expect(fixCalls).toBe(1);
    expect(recoverRes.fixCyclesUsed).toBe(1);
    expect(["DONE", "PAUSED_AT_GATE"]).toContain(recoverRes.status);
    expect(recoverRes.failureReplayPath).toBeUndefined();

    // 5c. Stalled Stage 6 runtime_verify (identical failure + zero diff change) halts as STALLED and writes redacted replay.html + repro.cast
    const stallDir = makeFactoryRepo({ verify_fix_cycles: 3, max_total_fix_cycles: 6 });
    const stallProj = loadProject(stallDir);
    stallProj.context.stage.current = "runtime_verify";
    stallProj.context.stage.status = "in_progress";
    persistContext(stallDir, stallProj.context);

    const token = makeSyntheticToken();
    let stallVerifyCalls = 0;
    let stallFixCalls = 0;
    const stallDriver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        if (brief.stage === "runtime_verify") {
          stallVerifyCalls++;
          return {
            ok: false,
            summary: `Persistent /checkout 500 leak=${token}`,
            error: `Persistent /checkout 500 leak=${token}`,
            durationMs: 5,
          };
        }
        if (brief.stage === "fix_cycle") {
          stallFixCalls++;
          // No file edits -> identical diff SHA triggers stall detection on next verify
          return { ok: true, summary: "No-op retry attempt", durationMs: 5 };
        }
        return { ok: true, summary: "ok", durationMs: 5 };
      },
    };

    const stallRes = await runFactory({
      rootDir: stallDir,
      driver: stallDriver,
      driverId: "mock",
      enforceStageGatekeepers: false,
      enforceDiffScope: false,
      detectStalls: true,
    });
    expect(stallRes.status).toBe("STALLED");
    expect(stallVerifyCalls).toBe(2);
    expect(stallFixCalls).toBe(1);
    expect(stallRes.blockedReason).toContain("stalled");
    expect(stallRes.failureReplayPath).toBeTruthy();
    expect(stallRes.failureReplayPath!.startsWith(".sdd/audit/evidence/")).toBe(true);

    const replayAbs = path.join(stallDir, stallRes.failureReplayPath!);
    expect(fs.existsSync(replayAbs)).toBe(true);
    const replayHtml = fs.readFileSync(replayAbs, "utf8");
    expect(replayHtml).toContain("Content-Security-Policy");
    expect(replayHtml).not.toContain(token);
    expect(replayHtml).toContain("[REDACTED:");
    // Companion repro.cast and self-gitignored evidence/.gitignore also exist
    expect(fs.existsSync(path.join(path.dirname(replayAbs), "repro.cast"))).toBe(true);
    expect(fs.readFileSync(path.join(stallDir, ".sdd/audit/evidence/.gitignore"), "utf8")).toContain("*");

    // 5d. Global max_total_fix_cycles=1 caps retries even when verify_fix_cycles=5 and diff keeps changing
    const capDir = makeFactoryRepo({ verify_fix_cycles: 5, max_total_fix_cycles: 1 });
    const capProj = loadProject(capDir);
    capProj.context.stage.current = "runtime_verify";
    capProj.context.stage.status = "in_progress";
    persistContext(capDir, capProj.context);

    let capAttempt = 0;
    const capDriver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        if (brief.stage === "runtime_verify") {
          capAttempt++;
          return { ok: false, summary: `Failure variant #${capAttempt}`, error: `err-${capAttempt}`, durationMs: 5 };
        }
        if (brief.stage === "fix_cycle") {
          capAttempt++;
          fs.writeFileSync(path.join(capDir, `attempt-${capAttempt}.txt`), String(capAttempt), "utf8");
          return { ok: true, summary: `Edited attempt-${capAttempt}.txt`, durationMs: 5 };
        }
        return { ok: true, summary: "ok", durationMs: 5 };
      },
    };

    const capRes = await runFactory({
      rootDir: capDir,
      driver: capDriver,
      driverId: "mock",
      enforceStageGatekeepers: false,
      enforceDiffScope: false,
      detectStalls: true,
    });
    expect(capRes.status).toBe("STALLED");
    expect(capRes.fixCyclesUsed).toBe(1);
    expect(capRes.blockedReason).toContain("exhausted retry cap");
    expect(capRes.failureReplayPath).toBeTruthy();
    expect(fs.existsSync(path.join(capDir, capRes.failureReplayPath!))).toBe(true);
  });
});
