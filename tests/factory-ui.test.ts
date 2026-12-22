import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { postBoardGist } from "../src/factory/context-board.ts";
import { LiveRunTracker } from "../src/factory/live-state.ts";
import { buildFactoryUiSnapshot, redactSensitiveText, UI_CAPS } from "../src/factory/ui-model.ts";
import {
  createFactoryUiHandler,
  exportFactoryUiSnapshot,
  startFactoryUiServer,
} from "../src/factory/ui-server.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

function createRichUiFixture(): string {
  const tmp = createTempStarterRepo("sdd-ui-fixture-");
  Bun.spawnSync(["git", "init", "-q"], { cwd: tmp });
  Bun.spawnSync(["git", "add", "-A"], { cwd: tmp });
  Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=t@t.local", "commit", "-qm", "init"], { cwd: tmp });

  const auditDir = path.join(tmp, ".sdd/audit");
  fs.mkdirSync(auditDir, { recursive: true });

  const syntheticToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
  fs.writeFileSync(
    path.join(auditDir, "factory-timeline.json"),
    JSON.stringify(
      {
        runId: "run-ui-01",
        initiativeId: "init-ui",
        updated_at: "2026-12-19T09:00:00.000Z",
        timeline: [
          {
            timestamp: "2026-12-19T08:58:00.000Z",
            step: 1,
            action: "STAGE(discovery)",
            role: "explainer",
            model: "claude-sonnet-4-6",
            verdict: "PASS",
            durationMs: 1200,
            usage: { totalTokens: 5000, costUsd: 0.025 },
            summary: `Scanned schema <script>alert(1)</script> contact user@example-corp.com token ${syntheticToken}`,
          },
          {
            timestamp: "2026-12-19T08:59:00.000Z",
            step: 2,
            action: "WAVE_1_TASK",
            role: "implementer",
            model: "codex",
            taskId: "T-01",
            verdict: "FAIL",
            durationMs: 3000,
            timeoutKind: "silence",
            lastActivityAgoMs: 180000,
            usage: { totalTokens: 7000, costUsd: 0.035 },
            summary: "[silence_timeout] codex-cli produced no activity </script><img src=x onerror=alert(2)>",
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  // Also add a .env file that must NEVER be readable via HTTP
  fs.writeFileSync(path.join(tmp, ".env"), "TOP_SECRET_KEY=never-leak-me\n", "utf8");

  postBoardGist(tmp, "init-ui", {
    type: "FACT",
    anchor: "src/app.ts",
    body: "Verified bronze table grain is unique by order_id",
    author: "implementer:T-01",
  });

  return tmp;
}

describe("IMP-019: Read-Only Hybrid Factory Live Dashboard & Deterministic Run Replay", () => {
  test("buildFactoryUiSnapshot projects allowlisted bounded fields, redacts secrets/emails, and accumulates replay totals", () => {
    const tmp = createRichUiFixture();
    try {
      const tracker = new LiveRunTracker(tmp, {
        runId: "live-run-1",
        projectId: "starter-project",
        initiativeId: "init-ui",
        driver: "claude-cli",
        currentStage: "implementation",
      });
      tracker.registerWorker({
        workerKey: "implementer:T-02#1",
        step: 3,
        action: "implementation",
        role: "implementer",
        model: "claude-sonnet-4-6",
        driver: "claude-cli",
        taskId: "T-02",
        timeoutMs: 600_000,
        silenceTimeoutMs: 180_000,
      });

      const snap = buildFactoryUiSnapshot(tmp);
      expect(snap.mode).toBe("readonly");
      expect(snap.overview.activeWorkers).toBe(1);
      expect(snap.timelines.length).toBe(1);
      const steps = snap.timelines[0].steps;
      expect(steps.length).toBe(2);
      expect(steps[0].cumTokens).toBe(5000);
      expect(steps[1].cumTokens).toBe(12000);
      expect(steps[1].cumDurationMs).toBe(4200);
      expect(steps[1].cumCostUsd).toBe(0.06);
      expect(steps[1].timeoutKind).toBe("silence");

      // Secrets and raw email PII are mechanically redacted
      expect(steps[0].summary).toContain("[REDACTED:github-pat]");
      expect(steps[0].summary).toContain("[REDACTED:email]");
      expect(steps[0].summary).not.toContain("user@example-corp.com");
      expect(JSON.stringify(snap)).not.toContain("never-leak-me");
      expect(redactSensitiveText("x".repeat(500), 40).length).toBeLessThanOrEqual(40);

      tracker.finalize();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("enforces read-only methods, loopback Host/Origin, one-time bootstrap auth cookie, security headers, and path traversal rejection", async () => {
    const tmp = createRichUiFixture();
    try {
      const { handler, bootstrapToken, sessionToken } = createFactoryUiHandler({
        workspaceRoot: tmp,
        bootstrapToken: "boot-token-test-12345",
        sessionToken: "sess-token-test-67890",
        disableFsWatch: true,
      });

      // 1. Unauthenticated request -> 401
      const unauth = await handler(new Request("http://127.0.0.1:4173/api/snapshot"));
      expect(unauth.status).toBe(401);

      // 2. Non-GET/HEAD mutation attempt -> 405
      const postRes = await handler(
        new Request("http://127.0.0.1:4173/api/snapshot", {
          method: "POST",
          headers: { Cookie: `sdd_ui_session=${sessionToken}` },
        }),
      );
      expect(postRes.status).toBe(405);

      // 3. Non-loopback Host -> 403; Cross-origin Origin -> 403; Zero CORS headers
      const badHost = await handler(
        new Request("http://127.0.0.1:4173/", {
          headers: { Host: "evil.example.com", Cookie: `sdd_ui_session=${sessionToken}` },
        }),
      );
      expect(badHost.status).toBe(403);
      expect(badHost.headers.get("access-control-allow-origin")).toBeNull();

      const badOrigin = await handler(
        new Request("http://127.0.0.1:4173/api/snapshot", {
          headers: { Origin: "https://evil.example.com", Cookie: `sdd_ui_session=${sessionToken}` },
        }),
      );
      expect(badOrigin.status).toBe(403);

      // 4. Prefetch / HEAD probes must NOT burn the one-time bootstrap token
      const headProbe = await handler(
        new Request(`http://127.0.0.1:4173/?token=${bootstrapToken}`, { method: "HEAD" }),
      );
      expect(headProbe.status).toBe(204);
      expect(headProbe.headers.get("set-cookie")).toBeNull();

      const prefetchProbe = await handler(
        new Request(`http://127.0.0.1:4173/?token=${bootstrapToken}`, {
          headers: { "Sec-Purpose": "prefetch" },
        }),
      );
      expect(prefetchProbe.status).toBe(204);
      expect(prefetchProbe.headers.get("set-cookie")).toBeNull();

      // One-time bootstrap token -> 302 + HttpOnly SameSite=Strict cookie; replay rejected with 401
      const boot = await handler(new Request(`http://127.0.0.1:4173/?token=${bootstrapToken}`));
      expect(boot.status).toBe(302);
      const setCookie = boot.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      expect(setCookie).toContain(`sdd_ui_session=${sessionToken}`);

      const bootReplay = await handler(new Request(`http://127.0.0.1:4173/?token=${bootstrapToken}`));
      expect(bootReplay.status).toBe(401);
      expect(await bootReplay.json()).toMatchObject({ reason: "bootstrap_already_used" });

      // Cross-site link click (e.g. IDE/webview) gets direct 200 HTML + SameSite=Strict cookie (no 302 cookie drop)
      const crossSiteCtx = createFactoryUiHandler({
        workspaceRoot: tmp,
        bootstrapToken: "cross-site-token-1234",
        sessionToken: "cross-site-sess-5678",
        disableFsWatch: true,
      });
      const crossSiteBoot = await crossSiteCtx.handler(
        new Request("http://127.0.0.1:4173/?token=cross-site-token-1234", {
          headers: { "Sec-Fetch-Site": "cross-site", Accept: "text/html" },
        }),
      );
      expect(crossSiteBoot.status).toBe(200);
      expect(crossSiteBoot.headers.get("content-type")).toContain("text/html");
      expect(crossSiteBoot.headers.get("set-cookie")).toContain("SameSite=Strict");

      // Unauthenticated browser navigation gets diagnostic HTML 401 page instead of raw JSON
      const htmlUnauth = await crossSiteCtx.handler(
        new Request("http://127.0.0.1:4173/", { headers: { Accept: "text/html" } }),
      );
      expect(htmlUnauth.status).toBe(401);
      expect(htmlUnauth.headers.get("content-type")).toContain("text/html");
      expect(await htmlUnauth.text()).toContain("missing_session");

      // 5. Authenticated snapshot + strict security headers
      const authHeaders = { Cookie: `sdd_ui_session=${sessionToken}` };
      const snapRes = await handler(new Request("http://127.0.0.1:4173/api/snapshot", { headers: authHeaders }));
      expect(snapRes.status).toBe(200);
      expect(snapRes.headers.get("cache-control")).toBe("no-store");
      expect(snapRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(snapRes.headers.get("x-frame-options")).toBe("DENY");
      expect(snapRes.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(snapRes.headers.get("access-control-allow-origin")).toBeNull();

      // 6. Path traversal & sensitive files (.env) rejected without revealing contents
      for (const badPath of ["/.env", "/%2e%2e/.env", "/etc/passwd", "/api/snapshot?project=../../etc"]) {
        const res = await handler(new Request(`http://127.0.0.1:4173${badPath}`, { headers: authHeaders }));
        expect([400, 404]).toContain(res.status);
        const body = await res.text();
        expect(body).not.toContain("never-leak-me");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("live loopback Bun.serve streams monotonic SSE revisions on timeline change with polling fallback", async () => {
    const tmp = createRichUiFixture();
    const srv = startFactoryUiServer({
      workspaceRoot: tmp,
      port: 0,
      ssePollIntervalMs: 120,
      disableFsWatch: true,
    });
    const controller = new AbortController();
    try {
      expect(srv.url.startsWith("http://127.0.0.1:")).toBe(true);
      const sseRes = await fetch(`${srv.url}api/events`, {
        headers: { Cookie: `sdd_ui_session=${srv.sessionToken}` },
        signal: controller.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";

      const readUntil = async (predicate: (text: string) => boolean, timeoutMs = 3_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const { value, done } = await Promise.race([
            reader.read(),
            new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), 500)),
          ]);
          if (value) received += decoder.decode(value, { stream: true });
          if (predicate(received)) return;
          if (done) break;
        }
      };

      // Initial revision event
      await readUntil((t) => t.includes('"revision":1'));
      expect(received).toContain("event: revision");

      // Mutate timeline -> polling fallback detects hash change and emits revision 2
      const tlPath = path.join(tmp, ".sdd/audit/factory-timeline.json");
      const cur = JSON.parse(fs.readFileSync(tlPath, "utf8")) as { timeline: Array<Record<string, unknown>> };
      cur.timeline.push({
        timestamp: "2026-12-19T09:01:00.000Z",
        step: 3,
        action: "STAGE(done)",
        role: "verifier",
        model: "codex",
        verdict: "PASS",
        durationMs: 500,
        summary: "All checks passed",
      });
      fs.writeFileSync(tlPath, JSON.stringify(cur, null, 2), "utf8");

      await readUntil((t) => t.includes('"revision":2'));
      expect(received).toContain('"revision":2');
      controller.abort();
    } finally {
      controller.abort();
      srv.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("static --export creates self-contained offline HTML with SHA-256 CSP, </script>-safe JSON, zero external URLs, and overwrite guard", () => {
    const tmp = createRichUiFixture();
    try {
      const outFile = path.join(tmp, "out/replay.html");
      const first = exportFactoryUiSnapshot(tmp, outFile);
      expect(fs.existsSync(first.outPath)).toBe(true);
      const html = fs.readFileSync(first.outPath, "utf8");

      // Restrictive SHA-256 hash CSP & zero external script/link CDNs
      expect(html).toContain('http-equiv="Content-Security-Policy"');
      expect(html).toContain("'sha256-");
      expect(html).not.toMatch(/<script[^>]+src=/i);
      expect(html).not.toMatch(/<link[^>]+href=/i);

      // Escaped embedded JSON (no raw </script> breakouts or leaked secrets)
      expect(html).toContain("window.__SDD_STATIC_SNAPSHOT__ = ");
      expect(html).toContain("[REDACTED:github-pat]");
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).not.toContain("never-leak-me");

      // Overwrite guard refuses without force: true, succeeds with force: true
      expect(() => exportFactoryUiSnapshot(tmp, outFile)).toThrow(/already exists/i);
      const overwritten = exportFactoryUiSnapshot(tmp, outFile, { force: true });
      expect(overwritten.bytes).toBeGreaterThan(1000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("product drill-down data survives a busier neighbour: per-scope rows, uncapped spend totals, numeric PR order", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-ui-fleet-"));
    const addProduct = (id: string, runs: number, day: number, prs: number) => {
      const root = path.join(ws, "data-products/demo", id);
      fs.mkdirSync(path.dirname(root), { recursive: true });
      fs.renameSync(createTempStarterRepo("sdd-ui-product-"), root);
      const cfg = path.join(root, ".sdd/config.yaml");
      fs.writeFileSync(cfg, fs.readFileSync(cfg, "utf8").replace(/^(project:\s*\n\s+id:).*$/m, `$1 ${id}`), "utf8");
      const initId = loadProject(root).context.initiative.id;
      const rows = Array.from({ length: runs }, (_, i) =>
        [`2026-01-${day}T00:${String(i).padStart(2, "0")}:00Z`, `${id}-r${i}`, initId, "DONE", "claude-cli", "draft", 5, 0, 1000, "0.1000", "ok", "cli"].join("\t"),
      );
      fs.mkdirSync(path.join(root, ".sdd/audit"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".sdd/audit/factory-runs.tsv"),
        ["timestamp\trun_id\tinitiative\tstatus\tdriver\trung\tsteps\tfix_cycles\ttokens\tcost_usd\tnote\tusage_source", ...rows].join("\n") + "\n",
        "utf8",
      );
      fs.mkdirSync(path.join(root, ".sdd/prs"), { recursive: true });
      for (let n = 1; n <= prs; n++) {
        fs.writeFileSync(
          path.join(root, `.sdd/prs/PR-${n}.yaml`),
          `id: PR-${n}\ninitiative_id: ${initId}\nbranch: feat/${n}\nbase_branch: main\nstatus: open\nprovider: local\ncomments: []\n`,
          "utf8",
        );
      }
    };
    try {
      // "a-quiet" is discovered first and has only old runs, so a plain global cap would drop all of its rows.
      addProduct("a-quiet", 3, 10, 2);
      addProduct("b-busy", 55, 20, 30);
      const snap = buildFactoryUiSnapshot(ws);
      const rowsOf = <T extends { projectId: string }>(rows: T[], id: string) => rows.filter((r) => r.projectId === id);
      const quiet = rowsOf(snap.inbox, "a-quiet")[0]!;
      const busy = rowsOf(snap.inbox, "b-busy")[0]!;

      expect(rowsOf(snap.runHistory, "a-quiet").map((r) => r.runId)).toEqual(["a-quiet-r0", "a-quiet-r1", "a-quiet-r2"]);
      expect(rowsOf(snap.runHistory, "b-busy").length).toBe(UI_CAPS.maxRunsHistory);
      expect(snap.runHistory.at(-1)?.runId).toBe("b-busy-r54");

      // Spend totals count every ledger row, not just the rows shipped to the browser.
      expect(quiet.ledgerRuns).toBe(3);
      expect(busy.ledgerRuns).toBe(55);
      expect(busy.ledgerCostUsd).toBeCloseTo(5.5, 4);
      expect(snap.overview.ledgerRuns).toBe(58);
      expect(snap.overview.ledgerCostUsd).toBeCloseTo(5.8, 4);

      expect(rowsOf(snap.prs, "a-quiet").map((p) => p.id)).toEqual(["PR-1", "PR-2"]);
      expect(rowsOf(snap.prs, "b-busy").at(-1)?.id).toBe("PR-30");
      expect(rowsOf(snap.prs, "b-busy").length).toBe(UI_CAPS.maxPrs);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test("frontend assets never rely on inline style attributes, which the live CSP (style-src 'self') drops", () => {
    const dir = path.join(REPO_ROOT, "assets/factory-ui");
    expect(fs.readFileSync(path.join(dir, "index.html"), "utf8")).not.toMatch(/\sstyle=/);
    expect(fs.readFileSync(path.join(dir, "app.js"), "utf8")).toContain("node.style.cssText");
    // dag.js builds SVG nodes through setAttribute, so a style key there would be dropped too.
    expect(fs.readFileSync(path.join(dir, "modules/dag.js"), "utf8")).not.toMatch(/svgEl\([^)]*\bstyle:/);
  });
});
