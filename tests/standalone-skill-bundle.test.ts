import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildOrCheckStandaloneQaBundle, STANDALONE_QA_BUNDLE_DIR } from "../scripts/build-standalone-qa.ts";
import { callMcpToolSync, listMcpToolsSync } from "../src/mcp-client.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SOURCE_BUNDLE = path.join(REPO_ROOT, STANDALONE_QA_BUNDLE_DIR);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("IMP-022: Portable Self-Contained Black-Box QA Skill Bundle", () => {
  test("1. Copying only skills/standalone/black-box-qa into an external non-SDD repo runs detect & multi-surface QA with zero SDD Forge files", async () => {
    const extRepo = makeTempDir("sdd-ext-non-sdd-");
    const copiedSkillDir = path.join(extRepo, ".claude", "skills", "black-box-qa");
    fs.cpSync(SOURCE_BUNDLE, copiedSkillDir, { recursive: true });

    // Confirm all modular companion & adaptation files exist inside the copied folder
    for (const rel of [
      "SKILL.md",
      "README.md",
      "LICENSE",
      "templates/qa-target.yaml",
      "references/ui.md",
      "references/api.md",
      "references/data.md",
      "references/semantic.md",
      "references/ai.md",
      "references/bug-report.md",
      "scripts/qa.js",
      "scripts/qa-findings-mcp.js",
    ]) {
      expect(fs.existsSync(path.join(copiedSkillDir, rel))).toBe(true);
    }

    const skillMd = fs.readFileSync(path.join(copiedSkillDir, "SKILL.md"), "utf8");
    expect(skillMd).not.toContain("bun run qa");
    expect(skillMd).toContain("references/ui.md");
    expect(skillMd).toContain("references/api.md");
    expect(skillMd).toContain("references/data.md");
    expect(skillMd).toContain("references/bug-report.md");

    // Set up an arbitrary non-SDD project (NO .sdd/, NO package.json, NO src/)
    fs.writeFileSync(path.join(extRepo, "PRD.md"), "# Payments Service\n- GET /status returns 200\n", "utf8");
    const dbPath = path.join(extRepo, "payments.sqlite");
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE ledger (id INT, amount REAL); INSERT INTO ledger VALUES (1, -25.0);`);
    db.close();

    const syntheticPat = ["ghp", "M1N2O3P4Q5R6S7T8U9V0W1X2Y3Z4A5B6C7D8"].join("_");
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/status") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.pathname === "/crash") {
          return new Response(`Boom for ops@example-corp.com key=${syntheticPat}`, { status: 500 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const qaScript = path.join(copiedSkillDir, "scripts/qa.js");

      // Run `detect` from the copied standalone script outside SDD Forge
      const detectProc = Bun.spawnSync([process.execPath, qaScript, "detect", "--root", extRepo, "--json"], {
        cwd: extRepo,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(detectProc.exitCode).toBe(0);
      const detected = JSON.parse(new TextDecoder().decode(detectProc.stdout));
      expect(detected.isSddProject).toBe(false);
      expect(detected.detectedFiles.requirements).toContain("PRD.md");
      expect(detected.detectedFiles.sqliteDbs).toContain("payments.sqlite");

      // Write a standalone qa-target.yaml and run `scripts/qa.js run`
      fs.writeFileSync(
        path.join(extRepo, "qa-target.yaml"),
        `version: "1.0.0"
environment: local
min_repro_runs: 2
surfaces:
  api:
    base_url: "http://127.0.0.1:${srv.port}"
    routes:
      - path: /status
        expected_status: 200
      - path: /crash
        expected_status: 200
  data:
    engine: sqlite
    path: payments.sqlite
    queries:
      - name: no_negative_ledger
        sql: "SELECT * FROM ledger WHERE amount < 0"
        expect_max_rows: 0
        severity: critical
`,
        "utf8",
      );

      // Use async Bun.spawn so the in-process Bun.serve event loop can handle child HTTP requests cleanly
      const runProc = Bun.spawn(
        [process.execPath, qaScript, "run", "--root", extRepo, "--config", "qa-target.yaml", "--json"],
        { cwd: extRepo, stdout: "pipe", stderr: "pipe" },
      );
      const [exitCode, stdoutText] = await Promise.all([runProc.exited, new Response(runProc.stdout).text()]);
      expect(exitCode).toBe(0);
      const report = JSON.parse(stdoutText);
      expect(report.summary.verified).toBe(2);
      expect(report.summary.blockingCount).toBe(2);

      const reportJsonPath = path.join(extRepo, ".qa-reports/qa-findings.json");
      expect(fs.existsSync(reportJsonPath)).toBe(true);
      const rawReport = fs.readFileSync(reportJsonPath, "utf8");
      expect(rawReport).not.toContain(syntheticPat);
      expect(rawReport).not.toContain("ops@example-corp.com");
      expect(rawReport).toContain("[REDACTED:github-pat]");
    } finally {
      srv.stop(true);
    }
  });

  test("2. Copied standalone qa-findings-mcp.js speaks JSON-RPC 2.0 read-only MCP with zero external imports", () => {
    const extRepo = makeTempDir("sdd-ext-mcp-");
    const copiedSkillDir = path.join(extRepo, "black-box-qa");
    fs.cpSync(SOURCE_BUNDLE, copiedSkillDir, { recursive: true });

    const reportPath = path.join(extRepo, "qa-findings.json");
    fs.writeFileSync(
      reportPath,
      JSON.stringify({
        schemaVersion: "1.0.0",
        generatedAt: new Date().toISOString(),
        targetRoot: "ext-app",
        environment: "local",
        minReproRuns: 2,
        requirements: ["PRD.md"],
        surfacesEvaluated: ["api"],
        toolsDetected: { bun_http: true },
        skippedSurfaces: [],
        summary: {
          total: 1,
          verified: 1,
          flaky: 0,
          blockingCount: 1,
          bySeverity: { critical: 1, high: 0, medium: 0, low: 0 },
          bySurface: { api: 1 },
        },
        findings: [
          {
            id: "QA-001",
            fingerprint: "abcdef0123456789abcdef01",
            status: "verified",
            severity: "critical",
            surface: "api",
            adapter: "bun_http",
            failureClass: "http_5xx",
            title: "Crash on /checkout",
            target: "http://127.0.0.1:4000/checkout?token=secret123",
            expected: "HTTP 200",
            actual: "HTTP 500 for alice@example-corp.com",
            reproRuns: 2,
            reproPassed: 0,
            occurrences: 1,
            repro: { kind: "http", method: "GET", url: "http://127.0.0.1:4000/checkout?token=secret123", summary: "GET /checkout" },
            evidence: ["alice@example-corp.com"],
          },
        ],
      }),
      "utf8",
    );

    const mcpSpec = {
      command: process.execPath,
      args: [path.join(copiedSkillDir, "scripts/qa-findings-mcp.js"), "--report", reportPath],
      cwd: extRepo,
    };

    const tools = listMcpToolsSync(mcpSpec);
    expect(tools.map((t) => t.name).sort()).toEqual(["qa_get_finding", "qa_get_repro", "qa_list_findings"]);

    const listRes = callMcpToolSync(mcpSpec, "qa_list_findings", { status: "verified" });
    expect(listRes.isError).toBe(false);
    expect(listRes.text).toContain("QA-001");
    expect(listRes.text).not.toContain("alice@example-corp.com");
    expect(listRes.text).not.toContain("secret123");

    const getRes = callMcpToolSync(mcpSpec, "qa_get_finding", { id: "QA-001" });
    expect(getRes.isError).toBe(false);
    expect(getRes.text).toContain("[REDACTED:email]");
    expect(getRes.text).toContain("REDACTED");

    // Mutating / unknown tools are strictly rejected
    const badRes = callMcpToolSync(mcpSpec, "qa_execute_repro", { id: "QA-001" });
    expect(badRes.isError).toBe(true);
  });

  test("3. Standalone bundle build --check verifies byte-for-byte hash parity and rejects drifted scripts", async () => {
    const clean = await buildOrCheckStandaloneQaBundle({ repoRoot: REPO_ROOT, checkOnly: true });
    expect(clean.ok).toBe(true);
    expect(clean.errors).toEqual([]);
    expect(clean.files.map((f) => f.outName)).toEqual(["qa.js", "qa-findings-mcp.js"]);

    // Tamper with a copied bundle directory and assert `--check` fails deterministically
    const driftedDir = makeTempDir("sdd-drifted-bundle-");
    fs.cpSync(SOURCE_BUNDLE, driftedDir, { recursive: true });
    fs.appendFileSync(path.join(driftedDir, "scripts/qa.js"), "\n// drifted hand edit\n", "utf8");

    const drifted = await buildOrCheckStandaloneQaBundle({
      repoRoot: REPO_ROOT,
      checkOnly: true,
      bundleDir: driftedDir,
    });
    expect(drifted.ok).toBe(false);
    expect(drifted.errors.some((e) => e.includes("Stale or modified standalone script"))).toBe(true);

    // Cross-Bun-version parity: a valid bundle built by another Bun version (matching source-sha256 & body-sha256) passes `--check`
    const crossVerDir = makeTempDir("sdd-cross-bun-bundle-");
    fs.cpSync(SOURCE_BUNDLE, crossVerDir, { recursive: true });
    const crossQaPath = path.join(crossVerDir, "scripts/qa.js");
    const origQa = fs.readFileSync(crossQaPath, "utf8");
    fs.writeFileSync(crossQaPath, origQa.replace(/\/\/ bun-version: [^\n]+/, "// bun-version: 9.9.9-ci"), "utf8");
    const crossPass = await buildOrCheckStandaloneQaBundle({
      repoRoot: REPO_ROOT,
      checkOnly: true,
      bundleDir: crossVerDir,
    });
    expect(crossPass.ok).toBe(true);

    // Cross-Bun-version with stale source-sha256 MUST still fail
    fs.writeFileSync(
      crossQaPath,
      fs.readFileSync(crossQaPath, "utf8").replace(/\/\/ source-sha256: [a-f0-9]{64}/, `// source-sha256: ${"0".repeat(64)}`),
      "utf8",
    );
    const staleSource = await buildOrCheckStandaloneQaBundle({
      repoRoot: REPO_ROOT,
      checkOnly: true,
      bundleDir: crossVerDir,
    });
    expect(staleSource.ok).toBe(false);
    expect(staleSource.errors.some((e) => e.includes("TypeScript sources changed"))).toBe(true);

    // Missing LICENSE inside bundle also fails `--check`
    fs.rmSync(path.join(driftedDir, "LICENSE"));
    const missingLic = await buildOrCheckStandaloneQaBundle({
      repoRoot: REPO_ROOT,
      checkOnly: true,
      bundleDir: driftedDir,
    });
    expect(missingLic.ok).toBe(false);
    expect(missingLic.errors.some((e) => e.includes("LICENSE"))).toBe(true);
  });
});
