import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import {
  buildApprovalPackage,
  evaluateDoubtDrivenTriggers,
  filterEvidenceOnlyDoubtIssues,
} from "../src/factory/reliability.ts";
import { loadProject } from "../src/loader.ts";
import { onboardProject } from "../src/onboard.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("IMP-003: Triggered Evidence-Only adversarial_critic (doubt_driven) in Stage 5", () => {
  test("evaluateDoubtDrivenTriggers canonicalizes aliases, scopes PII to changed surfaces, and skips docs-only diffs", () => {
    const dir = makeTempDir("sdd-doubt-triggers-");
    try {
      onboardProject(WORKSPACE_ROOT, {
        target: dir,
        name: "doubt-demo",
        packs: ["data-engineering"],
        runtimes: ["claude-code"],
      });
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src/transform.ts"), "export const hash = (customer_email: string) => customer_email;\n", "utf8");
      fs.writeFileSync(path.join(dir, "docs/guide.md"), "# Guide\n", "utf8");

      const loaded = loadProject(dir);
      loaded.context.discovery = {
        entities: [{ name: "raw_orders", pii_candidates: ["customer_email"] }],
        seams: [],
        risks: [],
        open_questions: [],
      };

      // Docs-only change does NOT trigger PII critic
      const docsEval = evaluateDoubtDrivenTriggers(dir, loaded, ["docs/guide.md"]);
      expect(docsEval.shouldTrigger).toBe(false);

      // Changed PII-bearing source file triggers pii_detected
      const piiEval = evaluateDoubtDrivenTriggers(dir, loaded, ["src/transform.ts"]);
      expect(piiEval.shouldTrigger).toBe(true);
      expect(piiEval.matchedTriggers).toContain("pii_detected");

      // Migration & NO_UNDO infra paths trigger canonical triggers
      const infraEval = evaluateDoubtDrivenTriggers(dir, loaded, ["migrations/001.sql", "infra/deploy.tf"]);
      expect(infraEval.shouldTrigger).toBe(true);
      expect(infraEval.matchedTriggers).toContain("schema_migration");
      expect(infraEval.matchedTriggers).toContain("irreversible_operation");

      // Disabled doubt_driven returns false
      loaded.config.governance.doubt_driven = { enabled: false, max_cycles: 2, triggers: ["pii_detected"] };
      expect(evaluateDoubtDrivenTriggers(dir, loaded, ["src/transform.ts"]).shouldTrigger).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("filterEvidenceOnlyDoubtIssues keeps concrete file/command findings and mechanically drops unverified speculation", () => {
    const res = filterEvidenceOnlyDoubtIssues([
      { id: "D-1", severity: "blocking", description: "Raw email leaked", evidence: "src/transform.ts:42 outputs customer_email unmasked" },
      { id: "D-2", severity: "blocking", description: "Speculative concern", evidence: "reviewer-output" },
      { id: "D-3", severity: "blocking", description: "Empty evidence", evidence: "" },
      { id: "D-4", severity: "blocking", description: "Vague intuition", evidence: "might break in production someday" },
    ]);

    expect(res.verified.length).toBe(1);
    expect(res.verified[0].id).toBe("D-1");
    expect(res.droppedUnverifiedCount).toBe(3);
  });

  test("orchestrator dispatches adversarial_critic ONLY when triggered, drops unverified speculation, resolves real findings, and persists Box 3 audit", async () => {
    const dir = makeTempDir("sdd-doubt-orch-");
    try {
      onboardProject(WORKSPACE_ROOT, {
        target: dir,
        name: "doubt-orch",
        packs: ["data-engineering"],
        runtimes: ["claude-code"],
      });
      fs.mkdirSync(path.join(dir, "migrations"), { recursive: true });
      fs.writeFileSync(path.join(dir, "migrations/001_orders.sql"), "CREATE TABLE orders (id TEXT);\n", "utf8");

      const ctxPath = path.join(dir, ".sdd/context.yaml");
      const ctx = Bun.YAML.parse(fs.readFileSync(ctxPath, "utf8")) as Record<string, any>;
      ctx.stage = { current: "implementation", status: "in_progress" };
      ctx.gates.gate_1_discovery.status = "approved";
      ctx.gates.gate_2_requirements.status = "approved";
      ctx.gates.gate_3_spec.status = "approved";
      ctx.gates.gate_4_plan.status = "approved";
      ctx.tasks = [
        {
          id: "T-01",
          title: "Orders DDL migration",
          slice_type: "vertical_slice",
          seam: "orders_ddl",
          status: "done",
          blocked_by: [],
          output_paths: ["migrations/001_orders.sql"],
          spec_refs: ["REQ-01"],
        },
      ];
      fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

      let criticCalls = 0;
      const res = await runFactory({
        rootDir: dir,
        driverId: "mock",
        runDoubtCritic: true,
        enforceStageGatekeepers: false,
        maxSteps: 6,
        mockHandler: (brief) => {
          if (brief.role === "adversarial_critic") {
            criticCalls++;
            if (criticCalls === 1) {
              // Emit 1 real evidence-backed issue + 1 unverified placeholder claim (must be dropped!)
              return {
                ok: false,
                summary: "Found missing PK and one speculative worry",
                durationMs: 1,
                issues: [
                  {
                    id: "DOUBT-1",
                    axis: "doubt",
                    severity: "blocking",
                    description: "Missing PRIMARY KEY on orders table",
                    evidence: "migrations/001_orders.sql:1 defines id TEXT without PRIMARY KEY",
                    status: "open",
                  },
                  {
                    id: "DOUBT-SPEC",
                    axis: "doubt",
                    severity: "blocking",
                    description: "Maybe slow later",
                    evidence: "reviewer-output",
                    status: "open",
                  },
                ],
              };
            }
            return { ok: true, summary: "Verified migration fixed", durationMs: 1 };
          }
          return { ok: true, summary: "PASS", durationMs: 1 };
        },
      });

      expect(res.status).toBe("PAUSED_AT_GATE");
      expect(criticCalls).toBe(2); // cycle 1 failed -> fix -> cycle 2 passed

      const loaded = loadProject(dir);
      expect(loaded.context.doubt_audit?.verdict).toBe("pass");
      expect(loaded.context.doubt_audit?.triggers).toContain("schema_migration");
      expect(res.timeline.some((t) => t.summary.includes("dropped_unverified=1"))).toBe(true);

      // Box 3 survives reload and reports persisted doubt_audit
      const pkg = buildApprovalPackage(dir, loaded, {
        gateId: "gate_5_review",
        stage: "validation",
        escalatedBy: [],
        requiredApprovers: ["owner"],
      });
      const pkgMd = fs.readFileSync(path.join(dir, pkg.relativePath), "utf8");
      expect(pkgMd).toContain("Adversarial Critic (`doubt_driven`)");
      expect(pkgMd).toContain("schema_migration");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
