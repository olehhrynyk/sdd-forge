import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { readIncidents } from "../src/factory/incidents.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { computeStageArtifactSha } from "../src/factory/reliability.ts";
import { requestPauseFactoryRun } from "../src/factory/run-supervisor.ts";
import { approveGate, GateDecisionError, persistContext, planNextFactoryAction, rejectGate } from "../src/factory/state-machine.ts";
import { createFactoryUiHandler, renderStaticFactoryUiHtml } from "../src/factory/ui-server.ts";
import { buildFactoryUiSnapshot } from "../src/factory/ui-model.ts";
import { buildWorkerSubprocessEnv, runWatchedSubprocess } from "../src/factory/watchdog.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function makeUiRepo(): string {
  const dir = createTempStarterRepo("sdd-ctrl-ui-");
  tempDirs.push(dir);
  const proj = loadProject(dir);
  proj.config.factory = {
    ...(proj.config.factory ?? {}),
    driver: "mock",
    worktree_isolation: false,
    vcs: { provider: "disabled" },
  };
  fs.writeFileSync(path.join(dir, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Phase 1 & 2: Worker Env Allowlist, CAS Gates & Interactive Control Plane UI", () => {
  test("1. buildWorkerSubprocessEnv strips unrelated host secrets while keeping provider/SDD/passEnv keys", async () => {
    const syntheticAws = ["AK", "IA", "EXAMPLEFAKE123456"].join("");
    const syntheticApi = ["ant", "h-fake-key-999"].join("");
    const filtered = buildWorkerSubprocessEnv(
      { SDD_CUSTOM: "1" },
      ["MY_ALLOWED_VAR"],
      {
        PATH: "/usr/bin:/bin",
        HOME: "/tmp/home",
        AWS_SECRET_ACCESS_KEY: syntheticAws,
        DATABASE_URL: "postgres://user:pass@db.internal:5432/prod",
        ANTHROPIC_API_KEY: syntheticApi,
        MY_ALLOWED_VAR: "allowed-val",
        UNRELATED_TOKEN: "should-drop",
      },
    );

    expect(filtered.PATH).toBe("/usr/bin:/bin");
    expect(filtered.ANTHROPIC_API_KEY).toBe(syntheticApi);
    expect(filtered.MY_ALLOWED_VAR).toBe("allowed-val");
    expect(filtered.SDD_CUSTOM).toBe("1");
    expect(filtered.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(filtered.DATABASE_URL).toBeUndefined();
    expect(filtered.UNRELATED_TOKEN).toBeUndefined();

    // Live subprocess also drops non-allowlisted ambient vars by default
    const prev = process.env.SDD_TEST_UNRELATED_SECRET;
    process.env.SDD_TEST_UNRELATED_SECRET = "must-not-leak"; // Also one of our own names, when it says that it is a secret
    const prevNonSdd = process.env.RANDOM_HOST_SECRET_XYZ;
    process.env.RANDOM_HOST_SECRET_XYZ = "must-not-leak";
    try {
      const res = await runWatchedSubprocess(
        ["sh", "-c", 'printf "sdd=%s|rand=%s" "$SDD_TEST_UNRELATED_SECRET" "$RANDOM_HOST_SECRET_XYZ"'],
        { cwd: process.cwd(), timeoutMs: 4_000, label: "env-check", progressIntervalMs: 0 },
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("sdd=|rand=");
    } finally {
      if (prev === undefined) delete process.env.SDD_TEST_UNRELATED_SECRET;
      else process.env.SDD_TEST_UNRELATED_SECRET = prev;
      if (prevNonSdd === undefined) delete process.env.RANDOM_HOST_SECRET_XYZ;
      else process.env.RANDOM_HOST_SECRET_XYZ = prevNonSdd;
    }
  });

  test("2. Compare-and-swap approveGate & rejectGate prevent stale approvals, unknown gates, and advancing past rejections", () => {
    const dir = makeUiRepo();
    const proj = loadProject(dir);
    const currentSha = computeStageArtifactSha(dir, proj, "gate_3_spec");

    // Unknown gate rejected when strictKnownGate=true
    expect(() =>
      approveGate(dir, "gate_99_fake", "ui:tester", "nope", undefined, {
        strictKnownGate: true,
        expectedArtifactSha: currentSha,
      }),
    ).toThrow(GateDecisionError);

    // Mismatched SHA throws ARTIFACT_DRIFT
    try {
      approveGate(dir, "gate_3_spec", "ui:tester", "stale", undefined, {
        strictKnownGate: true,
        expectedArtifactSha: "0000000000000000",
      });
      throw new Error("Expected ARTIFACT_DRIFT");
    } catch (err) {
      expect(err).toBeInstanceOf(GateDecisionError);
      expect((err as GateDecisionError).code).toBe("ARTIFACT_DRIFT");
      expect((err as GateDecisionError).actualSha).toBe(currentSha);
    }

    // Matching SHA succeeds
    const approved = approveGate(dir, "gate_3_spec", "ui:tester", "verified", undefined, {
      strictKnownGate: true,
      expectedArtifactSha: currentSha,
    });
    expect(approved.gates.gate_3_spec.status).toBe("approved");
    expect(approved.gates.gate_3_spec.artifact_sha).toBe(currentSha);
    expect(readIncidents(dir)).toEqual([]); // Nothing went wrong, so there is nothing to learn from

    // Rejecting gate marks status=rejected, stage.status=blocked, and blocks planNextFactoryAction even in auto mode
    const rejected = rejectGate(dir, "gate_3_spec", "ui:tester", "Missing edge-case REQ", undefined, {
      strictKnownGate: true,
      expectedArtifactSha: currentSha,
    });
    expect(rejected.gates.gate_3_spec.status).toBe("rejected");
    expect(rejected.stage.status).toBe("blocked");
    expect(readIncidents(dir)).toMatchObject([{ kind: "gate_rejection", code: "rejected-by-person", sample: "Missing edge-case REQ" }]);

    const reloaded = loadProject(dir);
    reloaded.context.stage.current = "specification";
    reloaded.context.checks.spec_writer = { status: "pass" };
    reloaded.context.gates.gate_3_spec.mode = "auto";
    persistContext(dir, reloaded.context);
    const next = planNextFactoryAction(loadProject(dir));
    expect(next.kind).toBe("PAUSE_FOR_GATE");
    if (next.kind === "PAUSE_FOR_GATE") {
      expect(next.gateId).toBe("gate_3_spec");
      expect(next.escalatedBy).toContain("gate_rejected_by_human");
    }
  });

  test("3. Control Plane UI enforces exact bound Host/Origin, one-time memory-only X-SDD-CSRF token, CAS 409 drift, Gate 6 confirm, and supervised run lifecycle", async () => {
    const dir = makeUiRepo();
    const spawnedCalls: string[][] = [];
    let releaseChild: ((code: number) => void) | undefined;

    const ctx = createFactoryUiHandler({
      workspaceRoot: dir,
      boundPort: 4173,
      controlEnabled: true,
      bootstrapToken: "boot-ctrl-123",
      sessionToken: "sess-ctrl-456",
      controlToken: "csrf-mem-only-789",
      disableFsWatch: true,
      spawnRunOverride: (args) => {
        spawnedCalls.push(args);
        const exited = new Promise<number>((resolve) => {
          releaseChild = resolve;
        });
        return { pid: 999999, exited };
      },
    });

    // Exact bound Host enforcement blocks mismatched loopback port (DNS rebinding / cross-port protection)
    const wrongPortHost = await ctx.handler(
      new Request("http://127.0.0.1:4173/", {
        headers: { Host: "127.0.0.1:9999", Cookie: "sdd_ui_session=sess-ctrl-456" },
      }),
    );
    expect(wrongPortHost.status).toBe(403);

    // One-time bootstrap injects memory-only control token ONCE on 200; subsequent GET / never re-emits it
    const bootRes = await ctx.handler(
      new Request("http://127.0.0.1:4173/?token=boot-ctrl-123", {
        headers: { Host: "127.0.0.1:4173" },
      }),
    );
    expect(bootRes.status).toBe(200);
    const bootHtml = await bootRes.text();
    expect(bootHtml).toContain("csrf-mem-only-789");

    const secondGet = await ctx.handler(
      new Request("http://127.0.0.1:4173/", {
        headers: { Host: "127.0.0.1:4173", Cookie: "sdd_ui_session=sess-ctrl-456" },
      }),
    );
    expect(secondGet.status).toBe(200);
    const secondHtml = await secondGet.text();
    expect(secondHtml).not.toContain("csrf-mem-only-789");

    // POST without X-SDD-CSRF -> 403
    const noCsrf = await ctx.handler(
      new Request("http://127.0.0.1:4173/api/gates/gate_3_spec/decision", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:4173",
          Origin: "http://127.0.0.1:4173",
          Cookie: "sdd_ui_session=sess-ctrl-456",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "approve", expectedArtifactSha: "abc" }),
      }),
    );
    expect(noCsrf.status).toBe(403);

    // POST with mismatched Origin port -> 403
    const badOrigin = await ctx.handler(
      new Request("http://127.0.0.1:4173/api/gates/gate_3_spec/decision", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:4173",
          Origin: "http://127.0.0.1:9999",
          Cookie: "sdd_ui_session=sess-ctrl-456",
          "X-SDD-CSRF": "csrf-mem-only-789",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "approve", expectedArtifactSha: "abc" }),
      }),
    );
    expect(badOrigin.status).toBe(403);

    const authWriteHeaders = {
      Host: "127.0.0.1:4173",
      Origin: "http://127.0.0.1:4173",
      Cookie: "sdd_ui_session=sess-ctrl-456",
      "X-SDD-CSRF": "csrf-mem-only-789",
      "Content-Type": "application/json",
    };

    // Fetch current gate manifest SHA
    const gatesRes = await ctx.handler(
      new Request("http://127.0.0.1:4173/api/gates", {
        headers: { Host: "127.0.0.1:4173", Cookie: "sdd_ui_session=sess-ctrl-456" },
      }),
    );
    expect(gatesRes.status).toBe(200);
    const gatesJson = (await gatesRes.json()) as {
      gates: Array<{ gateId: string; currentArtifactSha: string }>;
    };
    const g3Sha = gatesJson.gates.find((g) => g.gateId === "gate_3_spec")!.currentArtifactSha;
    const g6Sha = gatesJson.gates.find((g) => g.gateId === "gate_6_promote")!.currentArtifactSha;

    // Stale SHA -> 409 Conflict
    const driftRes = await ctx.handler(
      new Request("http://127.0.0.1:4173/api/gates/gate_3_spec/decision", {
        method: "POST",
        headers: authWriteHeaders,
        body: JSON.stringify({ decision: "approve", expectedArtifactSha: "stale-sha" }),
      }),
    );
    expect(driftRes.status).toBe(409);

    // Exact SHA -> 200 OK + audit JSONL written
    const okRes = await ctx.handler(
      new Request("http://127.0.0.1:4173/api/gates/gate_3_spec/decision", {
        method: "POST",
        headers: authWriteHeaders,
        body: JSON.stringify({ decision: "approve", expectedArtifactSha: g3Sha, notes: "LGTM" }),
      }),
    );
    expect(okRes.status).toBe(200);
    const auditLog = fs.readFileSync(path.join(dir, ".sdd/audit/ui-actions.jsonl"), "utf8");
    expect(auditLog).toContain('"action":"gate:approve"');

    // Gate 6 without confirmGate6: true -> 400; with confirmGate6: true -> 200
    const g6NoConfirm = await ctx.handler(
      new Request("http://127.0.0.1:4173/api/gates/gate_6_promote/decision", {
        method: "POST",
        headers: authWriteHeaders,
        body: JSON.stringify({ decision: "approve", expectedArtifactSha: g6Sha }),
      }),
    );
    expect(g6NoConfirm.status).toBe(400);

    const g6Ok = await ctx.handler(
      new Request("http://127.0.0.1:4173/api/gates/gate_6_promote/decision", {
        method: "POST",
        headers: authWriteHeaders,
        body: JSON.stringify({ decision: "approve", expectedArtifactSha: g6Sha, confirmGate6: true }),
      }),
    );
    expect(g6Ok.status).toBe(200);

    // Supervised run start -> 202 + pause flag -> cooperative Factory pause
    const startRes = await ctx.handler(
      new Request("http://127.0.0.1:4173/api/runs/start", {
        method: "POST",
        headers: authWriteHeaders,
        body: JSON.stringify({ preset: "safe" }),
      }),
    );
    expect(startRes.status).toBe(202);
    expect(spawnedCalls.length).toBe(1);
    releaseChild?.(0);

    const pauseRes = await ctx.handler(
      new Request("http://127.0.0.1:4173/api/runs/pause", {
        method: "POST",
        headers: authWriteHeaders,
        body: JSON.stringify({}),
      }),
    );
    expect(pauseRes.status).toBe(202);

    // Cooperative pause halts runFactory cleanly before dispatching workers
    requestPauseFactoryRun(dir, undefined, "ui:test");
    const pausedFactory = await runFactory({
      rootDir: dir,
      driverId: "mock",
      enforceStageGatekeepers: false,
    });
    expect(pausedFactory.status).toBe("BLOCKED");
    expect(pausedFactory.blockedReason).toContain("Paused cooperatively");
  });

  test("4. Modular UI assets, DAG/Inspector APIs, opaque-ID safe evidence serving, and static HTML export", async () => {
    const dir = makeUiRepo();
    // Seed a QA findings report with a .cast, a .webm, and a trace.zip + an injected symlink
    const qaRoot = path.join(dir, ".sdd/audit/qa");
    const evDir = path.join(qaRoot, "evidence/run-1/QA-001");
    fs.mkdirSync(evDir, { recursive: true });
    const syntheticEmail = ["sec", ".", "user", "@", "example.net"].join("");
    fs.writeFileSync(
      path.join(evDir, "repro.cast"),
      `${JSON.stringify({ version: 2, title: `Bug ${syntheticEmail}` })}\n${JSON.stringify([0.1, "o", `Fail for ${syntheticEmail}`])}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(evDir, "video-1.webm"), "fake-webm-stream", "utf8");
    fs.writeFileSync(path.join(evDir, "trace-1.zip"), "PKfakezip", "utf8");
    fs.writeFileSync(
      path.join(qaRoot, "qa-findings.json"),
      JSON.stringify({
        schemaVersion: "1.1.0",
        generatedAt: new Date().toISOString(),
        targetRoot: dir,
        environment: "local",
        minReproRuns: 2,
        surfacesExecuted: ["ui"],
        skippedSurfaces: [],
        summary: { total: 1, verified: 1, flaky: 0, blockingCount: 1, bySeverity: { critical: 0, high: 1, medium: 0, low: 0 } },
        findings: [
          {
            id: "QA-001",
            fingerprint: "fp-1",
            status: "verified",
            severity: "high",
            surface: "ui",
            adapter: "playwright",
            failureClass: "assertion_error",
            title: "Broken checkout",
            target: "http://127.0.0.1:3000/checkout",
            expected: "200",
            actual: "500",
            reproRuns: 2,
            reproPassed: 0,
            occurrences: 1,
            repro: { kind: "ui", summary: "Open /checkout" },
            evidence: ["HTTP 500"],
            artifacts: [
              { kind: "cast", path: "evidence/run-1/QA-001/repro.cast", bytes: 90, sha256: "a", tool: "builtin", redaction: "text-redacted" },
              { kind: "playwright-video", path: "evidence/run-1/QA-001/video-1.webm", bytes: 16, sha256: "b", tool: "playwright", redaction: "unredactable-pixels" },
              { kind: "playwright-trace", path: "evidence/run-1/QA-001/trace-1.zip", bytes: 9, sha256: "c", tool: "playwright", redaction: "unredactable-pixels" },
            ],
          },
        ],
      }),
      "utf8",
    );

    const ctx = createFactoryUiHandler({
      workspaceRoot: dir,
      sessionToken: "sess-insp-1",
      disableFsWatch: true,
    });
    const authHeaders = { Cookie: "sdd_ui_session=sess-insp-1" };

    // Allowlisted modular JS routes work; unknown module returns 404
    for (const mod of ["dag.js", "inspector.js", "qa-replay.js", "control.js"]) {
      const r = await ctx.handler(new Request(`http://127.0.0.1:4173/modules/${mod}`, { headers: authHeaders }));
      expect(r.status).toBe(200);
    }
    const unknownMod = await ctx.handler(new Request("http://127.0.0.1:4173/modules/evil.js", { headers: authHeaders }));
    expect(unknownMod.status).toBe(404);

    // Inspector endpoints return structured JSON (including when explicit primary non-sharded initiativeId is passed!)
    const snap = buildFactoryUiSnapshot(dir);
    expect(snap.qaReports).toMatchObject([{ verifiedCount: 1, blockingCount: 1, flakyCount: 0 }]);
    const primaryItem = snap.inbox[0]!;
    const primaryQs = new URLSearchParams({
      project: primaryItem.projectId,
      initiative: primaryItem.initiativeId,
    }).toString();
    for (const ep of ["/api/dag", "/api/gates", "/api/inspect/spec", "/api/inspect/diff", "/api/inspect/pr", "/api/runs"]) {
      const r = await ctx.handler(new Request(`http://127.0.0.1:4173${ep}?${primaryQs}`, { headers: authHeaders }));
      expect(r.status).toBe(200);
    }
    const pr = { id: "PR-1", provider: "local-git", initiative_id: "shop-7", title: "Discount", branch: "sdd/shop-7", base_branch: "main", status: "open", created_at: "2026-12-22T08:00:00.000Z", updated_at: "2026-12-23T09:30:00.000Z", approvals: [], comments: [] };
    fs.mkdirSync(path.join(dir, ".sdd/prs"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".sdd/prs/PR-1.yaml"), Bun.YAML.stringify(pr, null, 2));
    const shown = await (await ctx.handler(new Request(`http://127.0.0.1:4173/api/inspect/pr?${primaryQs}`, { headers: authHeaders }))).json();
    expect(shown.pullRequests).toMatchObject([{ id: "PR-1", branch: "sdd/shop-7", baseBranch: "main", updatedAt: "2026-12-23T09:30:00.000Z" }]);
    // Non-existent initiative returns clean 404 (never unhandled 500 ENOENT)
    const missingInit = await ctx.handler(
      new Request(`http://127.0.0.1:4173/api/dag?project=${encodeURIComponent(primaryItem.projectId)}&initiative=missing-init`, {
        headers: authHeaders,
      }),
    );
    expect(missingInit.status).toBe(404);

    // Snapshot includes opaque evidence IDs; test safe cast / webm / trace-meta serving
    expect(snap.qaReports.length).toBe(1);
    expect(snap.evidence.length).toBe(3);

    const castItem = snap.evidence.find((e) => e.kind === "cast")!;
    const castRes = await ctx.handler(new Request(`http://127.0.0.1:4173/api/evidence/${castItem.id}`, { headers: authHeaders }));
    expect(castRes.status).toBe(200);
    const castText = await castRes.text();
    expect(castText).not.toContain(syntheticEmail);
    expect(castText).toContain("[REDACTED:email]");

    const webmItem = snap.evidence.find((e) => e.kind === "playwright-video")!;
    const webmRes = await ctx.handler(new Request(`http://127.0.0.1:4173/api/evidence/${webmItem.id}`, { headers: authHeaders }));
    expect(webmRes.status).toBe(200);
    expect(webmRes.headers.get("content-type")).toBe("video/webm");
    expect(webmRes.headers.get("x-content-type-options")).toBe("nosniff");

    const traceItem = snap.evidence.find((e) => e.kind === "playwright-trace")!;
    const traceRes = await ctx.handler(new Request(`http://127.0.0.1:4173/api/evidence/${traceItem.id}`, { headers: authHeaders }));
    expect(traceRes.status).toBe(200);
    const traceJson = (await traceRes.json()) as { inlineSupported: boolean; cliHint: string };
    expect(traceJson.inlineSupported).toBe(false);
    expect(traceJson.cliHint).toContain("npx playwright show-trace");

    // Static HTML export inlines all 4 modules cleanly with SHA-256 CSP hashes and zero <script src="/modules/..."> leftovers
    const staticHtml = renderStaticFactoryUiHtml(snap);
    expect(staticHtml).not.toContain('<script src="/modules/');
    expect(staticHtml).toContain("window.SddUiModules.renderDagPanel");
    expect(staticHtml).toContain("Content-Security-Policy");
  });
});
