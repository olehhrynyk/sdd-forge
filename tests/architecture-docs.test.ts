import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateSolutionArchitectureDoc, syncAdrsFromContext } from "../src/architecture-docs.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { loadProject, scaffoldDataProduct } from "../src/loader.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-arch-docs-"));
  tempDirs.push(dir);
  for (const sub of ["skills", "adapters", "schemas"]) {
    fs.symlinkSync(path.join(REPO_ROOT, sub), path.join(dir, sub));
  }
  const res = scaffoldDataProduct(dir, {
    domain: "commerce",
    name: "orders-mart",
    title: "Orders Daily Mart",
  });
  const rootDir = path.join(dir, res.relPath);

  // Seed realistic confirmed decisions, tasks, and one manual ADR
  const proj = loadProject(rootDir);
  proj.context.discovery = {
    entities: ["raw_orders (source)", "raw_customers (source)", "mart_orders_daily (target)"],
    seams: ["deduplicateCustomers(snapshots, salt)", "buildOrdersDaily(db, window, salt)"],
    risks: ["Raw PII in customer_email and customer_phone"],
    open_questions: [
      {
        id: "OQ-1",
        topic: "pii_masking_policy",
        priority: 1,
        status: "resolved",
        question: "How should customer_email and customer_phone be handled downstream?",
        options: ["A: Salted SHA-256 email, drop phone", "B: Keep raw email"],
        recommended: "A",
      },
    ],
  };
  proj.context.decisions = [
    {
      id: "D-01",
      topic: "pii_masking_policy",
      decision: "Hash customer_email with salted SHA-256 from CUSTOMER_EMAIL_SALT and drop customer_phone completely.",
      rationale: "Satisfies Zero Raw PII Downstream constitution invariant.",
      status: "confirmed",
      confirmed_by: "data_steward",
      confirmed_at: "2026-12-11T10:00:00Z",
      adr_ref: null,
    },
    {
      id: "D-02",
      topic: "partition_replacement_strategy",
      decision: "Use atomic per-date delete+insert inside a transaction per order_date_utc partition.",
      rationale: "Guarantees deterministic idempotent backfills.",
      status: "confirmed",
      confirmed_by: "tech_lead",
      confirmed_at: "2026-12-11T10:05:00Z",
      adr_ref: ".sdd/adr/0001-partition-replace.md",
    },
  ];
  proj.context.tasks = [
    {
      id: "T-01",
      title: "Customer dedup & salted email hash",
      slice_type: "vertical_slice",
      seam: "deduplicateCustomers(snapshots, salt)",
      blocked_by: [],
      output_paths: ["src/dedup.ts", "tests/dedup.test.ts"],
      spec_refs: ["REQ-01"],
      status: "done",
    },
    {
      id: "T-02",
      title: "Daily mart partition builder",
      slice_type: "vertical_slice",
      seam: "buildOrdersDaily(db, window, salt)",
      blocked_by: ["T-01"],
      output_paths: ["src/mart.ts", "tests/mart.test.ts"],
      spec_refs: ["REQ-02"],
      status: "done",
    },
  ];
  fs.writeFileSync(path.join(rootDir, ".sdd/context.yaml"), Bun.YAML.stringify(proj.context, null, 2), "utf8");

  // Write one pre-existing manual ADR for D-02
  const adrDir = path.join(rootDir, ".sdd/adr");
  fs.mkdirSync(adrDir, { recursive: true });
  fs.writeFileSync(
    path.join(adrDir, "0001-partition-replace.md"),
    `# ADR-0001: Atomic Partition Replace\n\n- **Status**: Accepted\n- **Date**: 2026-12-10\n\n## Decision\n\nUse atomic partition replacement per order_date_utc (D-02).\n`,
    "utf8",
  );

  // Add spec & design references
  const specDir = path.join(rootDir, ".sdd/specs", proj.context.initiative.id);
  fs.mkdirSync(specDir, { recursive: true });
  fs.writeFileSync(
    path.join(specDir, "spec.md"),
    "# Spec\n\n- REQ-01 (D-01): Salted SHA-256 email hashing, drop phone.\n- REQ-02 (D-02): Atomic partition replace.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(specDir, "design.md"),
    "# Technical Design\n\nSingle-file SQLite mart with read-only raw source isolation and deterministic seams.\n",
    "utf8",
  );

  return rootDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Architecture Decision Records & Solution Architecture Doc Generator", () => {
  test("syncAdrsFromContext preserves manual ADRs, generates missing decision ADRs, and is idempotent", () => {
    const rootDir = makeTempProject();
    const project = loadProject(rootDir);

    const first = syncAdrsFromContext(project);
    expect(first.records).toHaveLength(2);
    expect(first.created).toEqual([".sdd/adr/0002-pii-masking-policy.md"]);
    expect(first.unchanged).toEqual([".sdd/adr/0001-partition-replace.md"]);
    expect(fs.existsSync(first.readmePath)).toBe(true);

    const genAdr = fs.readFileSync(path.join(rootDir, ".sdd/adr/0002-pii-masking-policy.md"), "utf8");
    expect(genAdr).toContain("# ADR-0002: Pii Masking Policy");
    expect(genAdr).toContain("`D-01`");
    expect(genAdr).toContain("`REQ-01`");
    expect(genAdr).toContain("`T-01`");

    // Manual ADR stays untouched
    const manualAdr = fs.readFileSync(path.join(rootDir, ".sdd/adr/0001-partition-replace.md"), "utf8");
    expect(manualAdr).toContain("# ADR-0001: Atomic Partition Replace");

    // Second run creates 0 duplicates
    const second = syncAdrsFromContext(project);
    expect(second.created).toEqual([]);
    expect(second.records).toHaveLength(2);
  });

  test("generateSolutionArchitectureDoc writes docs/SOLUTION-ARCHITECTURE.md with Mermaid diagram, seams, ODPS/ODCS, and ADR log", () => {
    const rootDir = makeTempProject();
    const project = loadProject(rootDir);

    const res = generateSolutionArchitectureDoc(project);
    expect(res.relativeDocPath).toBe("docs/SOLUTION-ARCHITECTURE.md");
    expect(fs.existsSync(res.docPath)).toBe(true);
    expect(res.sections).toHaveLength(8);

    const doc = fs.readFileSync(res.docPath, "utf8");
    expect(doc).toContain("# Solution Architecture Document — Orders Daily Mart");
    expect(doc).toContain("```mermaid\nflowchart LR");
    expect(doc).toContain("```mermaid\nflowchart TB");
    expect(doc).toContain("### Components & Technology Stack Diagram");
    expect(doc).toContain("### Technology Stack & Integrations");
    expect(doc).toContain("deduplicateCustomers(snapshots, salt)");
    expect(doc).toContain("buildOrdersDaily(db, window, salt)");
    expect(doc).toContain("ADR-0001");
    expect(doc).toContain("ADR-0002");
    expect(doc).toContain("../.sdd/adr/README.md");
    expect(doc).toContain("Governance Gates & Review Status");
  });

  test("completed Factory run automatically syncs ADRs and generates docs/SOLUTION-ARCHITECTURE.md", async () => {
    const rootDir = makeTempProject();
    const proj = loadProject(rootDir);
    proj.config.factory = { ...(proj.config.factory ?? {}), worktree_isolation: false };
    fs.writeFileSync(path.join(rootDir, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    proj.context.stage.current = "runtime_verify";
    proj.context.stage.status = "awaiting_gate";
    proj.context.gates.gate_1_discovery = { mode: "human", status: "approved", escalated_by: null, approvers: [] };
    proj.context.gates.gate_2_requirements.status = "approved";
    proj.context.gates.gate_3_spec.status = "approved";
    proj.context.gates.gate_4_plan.status = "approved";
    proj.context.gates.gate_5_review.status = "approved";
    proj.context.gates.gate_6_promote.status = "approved";
    fs.writeFileSync(path.join(rootDir, ".sdd/context.yaml"), Bun.YAML.stringify(proj.context, null, 2), "utf8");

    const res = await runFactory({
      rootDir,
      driverId: "mock",
      autonomous: true,
      enforceStageGatekeepers: false,
    });

    expect(res.status).toBe("DONE");
    expect(fs.existsSync(path.join(rootDir, "docs/SOLUTION-ARCHITECTURE.md"))).toBe(true);
    expect(fs.readFileSync(path.join(rootDir, "docs/SOLUTION-ARCHITECTURE.md"), "utf8")).toContain(
      "Final (As-Built & Verified)",
    );
    expect(fs.existsSync(path.join(rootDir, ".sdd/adr/0002-pii-masking-policy.md"))).toBe(true);
    expect(res.timeline.some((t) => t.action === "GENERATE_ARCHITECTURE_DOCS" && t.verdict === "PASS")).toBe(true);

    // Confirm decision.adr_ref was backfilled into context.yaml
    const updatedProj = loadProject(rootDir);
    expect(updatedProj.context.decisions.find((d) => d.id === "D-01")?.adr_ref).toBe(
      ".sdd/adr/0002-pii-masking-policy.md",
    );
  });

  test("Factory writes ADRs at Stage 1 (requirements) and Draft (As-Designed) Solution Architecture at Stage 2 (specification) before coding begins", async () => {
    const rootDir = makeTempProject();
    // Wipe pre-seeded ADRs so we prove Stage 1 creates them fresh
    fs.rmSync(path.join(rootDir, ".sdd/adr"), { recursive: true, force: true });

    const proj = loadProject(rootDir);
    proj.config.factory = { ...(proj.config.factory ?? {}), worktree_isolation: false };
    fs.writeFileSync(path.join(rootDir, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    proj.context.stage.current = "discovery";
    proj.context.stage.status = "in_progress";
    proj.context.checks.explainer = { status: "pass", ran_at: "2026-12-11T00:00:00Z", failures: [] };
    proj.context.checks.interviewer = { status: "not_run", ran_at: null, failures: [] };
    proj.context.checks.spec = { status: "not_run", ran_at: null, failures: [] };
    proj.context.decisions = proj.context.decisions.map((d) => ({ ...d, adr_ref: null }));
    proj.context.gates.gate_1_discovery = { mode: "human", status: "approved", escalated_by: null, approvers: [] };
    proj.context.gates.gate_2_requirements.status = "pending";
    proj.context.gates.gate_3_spec.status = "pending";
    fs.writeFileSync(path.join(rootDir, ".sdd/context.yaml"), Bun.YAML.stringify(proj.context, null, 2), "utf8");

    // 1. Run until Gate 2 pause -> ADRs MUST already exist and decision.adr_ref backfilled BEFORE Stage 2!
    const stage1Res = await runFactory({
      rootDir,
      driverId: "mock",
      autonomous: false,
      enforceStageGatekeepers: false,
    });
    expect(stage1Res.status).toBe("PAUSED_AT_GATE");
    expect(stage1Res.pausedGate?.gateId).toBe("gate_2_requirements");
    expect(fs.existsSync(path.join(rootDir, ".sdd/adr/README.md"))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, ".sdd/adr/0001-pii-masking-policy.md"))).toBe(true);
    const afterStage1 = loadProject(rootDir);
    expect(afterStage1.context.decisions[0].adr_ref).toBe(".sdd/adr/0001-pii-masking-policy.md");

    // 2. Approve Gate 2 and run until Gate 3 pause -> Draft (As-Designed) Solution Architecture MUST exist BEFORE coding!
    afterStage1.context.gates.gate_2_requirements.status = "approved";
    fs.writeFileSync(path.join(rootDir, ".sdd/context.yaml"), Bun.YAML.stringify(afterStage1.context, null, 2), "utf8");
    const stage2Res = await runFactory({
      rootDir,
      driverId: "mock",
      autonomous: false,
      enforceStageGatekeepers: false,
    });
    expect(stage2Res.status).toBe("PAUSED_AT_GATE");
    expect(stage2Res.pausedGate?.gateId).toBe("gate_3_spec");
    const archPath = path.join(rootDir, "docs/SOLUTION-ARCHITECTURE.md");
    expect(fs.existsSync(archPath)).toBe(true);
    expect(fs.readFileSync(archPath, "utf8")).toContain("Draft (As-Designed)");
  });
});
