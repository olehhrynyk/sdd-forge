import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildWorkspaceInbox,
  formatFuzzReport,
  formatGardenReport,
  formatWorkspaceInbox,
  runCodeGardenSweep,
  runDataProductFuzz,
} from "../src/factory/operations.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Factory Operations (Morning Inbox, Adversarial Fuzz + Triage, Code Gardening)", () => {
  test("1. Workspace Morning Inbox aggregates pending gates, open questions, and healthy products across data-products/**", async () => {
    const ws = makeTempDir("sdd-inbox-ws-");
    const prodA = path.join(ws, "data-products/commerce/orders-mart");
    const prodB = path.join(ws, "data-products/finance/ledger-mart");
    fs.mkdirSync(path.dirname(prodA), { recursive: true });
    fs.mkdirSync(path.dirname(prodB), { recursive: true });

    const tplA = createTempStarterRepo("sdd-inb-a-");
    const tplB = createTempStarterRepo("sdd-inb-b-");
    tempDirs.push(tplA, tplB);
    fs.cpSync(tplA, prodA, { recursive: true });
    fs.cpSync(tplB, prodB, { recursive: true });

    // Product A: pause at human gate via draft rung -> emits Approval Package
    const projA = loadProject(prodA);
    projA.config.project.id = "orders-mart";
    projA.config.factory = { ...(projA.config.factory ?? {}), driver: "mock", worktree_isolation: false, vcs: { provider: "disabled" } };
    fs.writeFileSync(path.join(prodA, ".sdd/config.yaml"), Bun.YAML.stringify(projA.config, null, 2), "utf8");
    const resA = await runFactory({
      rootDir: prodA,
      driverId: "mock",
      autonomyRung: "draft",
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
    });
    expect(resA.status).toBe("PAUSED_AT_GATE");

    // Product A also has a sharded initiative awaiting Q&A answers
    initInitiative(prodA, { id: "refunds-q2", title: "Refunds Q2" });
    const sharded = loadProject(prodA, { initiativeId: "refunds-q2" });
    sharded.context.stage.current = "requirements";
    sharded.context.stage.status = "in_progress";
    sharded.context.discovery = {
      ...(sharded.context.discovery ?? {}),
      open_questions: [{ id: "Q-1", topic: "sla", question: "Refund cutoff?", status: "open" }],
    };
    persistContext(prodA, sharded.context, sharded.contextPath);

    // Product B: completed healthy Data Product
    const projB = loadProject(prodB);
    projB.config.project.id = "ledger-mart";
    projB.config.factory = { ...(projB.config.factory ?? {}), driver: "mock", worktree_isolation: false, vcs: { provider: "disabled" } };
    fs.writeFileSync(path.join(prodB, ".sdd/config.yaml"), Bun.YAML.stringify(projB.config, null, 2), "utf8");
    await runFactory({
      rootDir: prodB,
      driverId: "mock",
      autonomyRung: "full-autopilot",
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
    });

    const inbox = buildWorkspaceInbox(ws);
    expect(inbox.projectsScanned).toBe(2);
    expect(inbox.initiativesScanned).toBe(3);
    expect(inbox.actionRequired.length).toBe(2);
    expect(inbox.healthy.length).toBe(1);
    expect(inbox.healthy[0].projectId).toBe("ledger-mart");

    const gateItem = inbox.actionRequired.find((i) => i.pendingGateId === "gate_6_promote");
    expect(gateItem?.approvalPackagePath).toContain("approval-package-gate_6_promote.md");
    expect(gateItem?.recommendedCommand).toContain("--approve gate_6_promote");

    const qaItem = inbox.actionRequired.find((i) => i.initiativeId === "refunds-q2");
    expect(qaItem?.openQuestionCount).toBe(1);
    expect(qaItem?.recommendedCommand).toContain("factory answer");

    const formatted = formatWorkspaceInbox(inbox);
    expect(formatted).toContain("ACTION REQUIRED");
    expect(formatted).toContain("HEALTHY / COMPLETED");
  });

  test("2. Adversarial Fuzz Suite checks code + live SQLite mart invariants and triages REGRESSION vs PRE_EXISTING", () => {
    const dir = createTempStarterRepo("sdd-fuzz-");
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.mkdirSync(path.join(dir, "data"), { recursive: true });

    fs.writeFileSync(
      path.join(dir, "src/mart.ts"),
      `export function buildMart(rows: Array<{ id: string; gross: number; discount?: number | null }>) {
  if (rows.length === 0) return [];
  // CREATE TABLE IF NOT EXISTS mart_orders (order_id TEXT PRIMARY KEY, net_revenue_cents INTEGER)
  // LEFT JOIN customers ON c.id = o.id; ON CONFLICT(order_id) DO UPDATE SET net_revenue_cents = excluded.net_revenue_cents
  return rows.map((r) => ({ id: r.id, net: Math.max(0, r.gross - (r.discount ?? 0)) }));
}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "tests/mart.test.ts"), `export const token = "opaque-email-token";\n`, "utf8");

    // Seed clean SQLite mart
    const dbPath = path.join(dir, "data/warehouse.sqlite");
    const db = new Database(dbPath);
    db.run(`CREATE TABLE mart_orders (order_id TEXT PRIMARY KEY, customer_email_hash TEXT, net_revenue_cents INTEGER)`);
    db.run(`INSERT INTO mart_orders VALUES ('O-1', 'abc123hash', 5000)`);
    db.close();

    const clean = runDataProductFuzz(dir, loadProject(dir));
    expect(clean.releaseBlocked).toBe(false);
    expect(clean.regressions.length).toBe(0);
    expect(clean.passedCount).toBe(clean.probesRun);

    // Introduce a raw email literal into tests/ -> triggers REGRESSION blocking release!
    fs.writeFileSync(path.join(dir, "tests/mart.test.ts"), `export const leaked = "alice@realdomain.com";\n`, "utf8");
    const reg = runDataProductFuzz(dir, loadProject(dir));
    expect(reg.releaseBlocked).toBe(true);
    expect(reg.regressions.some((r) => r.id === "fuzz:pii-injection-probe")).toBe(true);

    // Record known failure in baseline -> next run classifies it PRE_EXISTING (logs backlog, does NOT block release)
    runDataProductFuzz(dir, loadProject(dir), { updateBaseline: true });
    const triaged = runDataProductFuzz(dir, loadProject(dir));
    expect(triaged.releaseBlocked).toBe(false);
    expect(triaged.preExisting.some((p) => p.id === "fuzz:pii-injection-probe")).toBe(true);
    expect(triaged.backlogPath).toBe(".sdd/audit/fuzz-backlog.md");
    expect(fs.existsSync(path.join(dir, triaged.backlogPath!))).toBe(true);

    // Now inject a NEW live warehouse violation (negative net_revenue_cents) -> blocks release as REGRESSION!
    const db2 = new Database(dbPath);
    db2.run(`INSERT INTO mart_orders VALUES ('O-2', 'def456hash', -100)`);
    db2.close();
    const newReg = runDataProductFuzz(dir, loadProject(dir));
    expect(newReg.releaseBlocked).toBe(true);
    expect(newReg.regressions.some((r) => r.id === "fuzz:live-warehouse-invariants")).toBe(true);
    expect(formatFuzzReport(newReg)).toContain("BLOCKED (REGRESSION)");
  });

  test("3. Code Gardening sweep detects unmapped REQs, missing seam tests, slop, and emits reviewable garden-tasks.yaml", () => {
    const dir = createTempStarterRepo("sdd-garden-");
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });

    const proj = loadProject(dir);
    // Add an unmapped REQ-99 to spec.md
    const specPath = path.join(dir, proj.context.artifacts!.spec_path!);
    fs.appendFileSync(specPath, "\n- REQ-99: Unmapped latency SLO requirement.\n", "utf8");

    // Add slop (`TODO` + `as any`) in src/helper.ts
    fs.writeFileSync(path.join(dir, "src/helper.ts"), `// TODO: clean up\nexport const x = (1 as any);\n`, "utf8");

    // Mark a task done with a seam that has no test
    proj.context.tasks = [
      {
        id: "T-01",
        title: "Untested seam",
        slice_type: "vertical_slice",
        seam: "untestedSeamFn",
        status: "done",
        blocked_by: [],
        output_paths: ["src/helper.ts"],
        spec_refs: ["REQ-01"],
      },
    ];
    persistContext(dir, proj.context);

    const report = runCodeGardenSweep(dir, loadProject(dir), { emitPlan: true });
    expect(report.healthScore).toBeLessThan(100);
    expect(report.findings.some((f) => f.category === "unmapped_req" && f.description.includes("REQ-99"))).toBe(true);
    expect(report.findings.some((f) => f.category === "missing_seam_test")).toBe(true);
    expect(report.findings.some((f) => f.category === "hygiene_slop")).toBe(true);
    expect(report.findings.some((f) => f.category === "docs_drift")).toBe(true);
    expect(report.emittedPlanPath).toBe(".sdd/audit/garden-tasks.yaml");
    expect(fs.existsSync(path.join(dir, report.emittedPlanPath!))).toBe(true);
    expect(formatGardenReport(report)).toContain("Health Score");
  });

  test("factory garden recognizes Python pytest seam tests (tests/test_*.py) and multi-symbol seams", () => {
    const dir = createTempStarterRepo("sdd-garden-py-");
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, "src/pkg"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/pkg/ingest.py"), "def fetch_daily():\n    return {}\n", "utf8");
    fs.writeFileSync(
      path.join(dir, "tests/test_ingest.py"),
      "from pkg.ingest import fetch_daily\n\ndef test_fetch():\n    assert fetch_daily() == {}\n",
      "utf8",
    );

    const proj = loadProject(dir);
    proj.context.tasks = [
      {
        id: "T-01",
        title: "Ingest seam",
        slice_type: "vertical_slice",
        seam: "ingest.fetch_daily (pure)",
        status: "done",
        blocked_by: [],
        output_paths: ["src/pkg/ingest.py", "tests/test_ingest.py"],
        spec_refs: ["REQ-01"],
      },
    ];
    persistContext(dir, proj.context);

    const report = runCodeGardenSweep(dir, loadProject(dir));
    expect(report.findings.some((f) => f.category === "missing_seam_test")).toBe(false);
  });
});
