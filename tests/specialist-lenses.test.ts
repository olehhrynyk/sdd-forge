import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import { buildApprovalPackage } from "../src/factory/reliability.ts";
import type { WorkerBrief } from "../src/factory/types.ts";
import { FRAMEWORK_ROOT } from "../src/framework.ts";
import { loadProject } from "../src/loader.ts";
import { onboardProject } from "../src/onboard.ts";
import { resolveSpecialistLenses } from "../src/specialist-lenses.ts";
import { sliceSpecForTask } from "../src/spec-slicer.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("IMP-004: Path-Triggered Specialist Lenses", () => {
  test("resolves built-in lenses, custom config review_lenses, active pack checklists, and adds zero lens overhead on plain docs", () => {
    const dir = makeTempDir("sdd-lenses-unit-");
    try {
      onboardProject(WORKSPACE_ROOT, {
        target: dir,
        name: "lenses-demo",
        packs: ["data-engineering"],
        runtimes: ["claude-code"],
      });
      const loaded = loadProject(dir);
      loaded.config.review_lenses = [
        {
          id: "billing-compliance",
          label: "Billing Compliance",
          match_paths: ["src/billing/**"],
          invariants: ["All monetary calculations use integer cents, never floating-point."],
        },
      ];

      // Plain docs -> zero built-in/custom lenses triggered
      const docsOnly = resolveSpecialistLenses(["docs/notes.md"], loaded);
      expect(docsOnly.lenses).toEqual([]);
      expect(docsOnly.specSliceSection).toBe("");
      // Active pack validation checklist is still surfaced for Stage 5 reviewer_standards
      expect(docsOnly.packChecklists.some((c) => c.includes("data-product-gates.md"))).toBe(true);

      // Multi-domain paths trigger exact matching lenses
      const multi = resolveSpecialistLenses(
        [
          "Dockerfile",
          ".github/workflows/ci.yml",
          "src/auth/jwt.ts",
          "migrations/001_init.sql",
          "tests/jwt.test.ts",
          "src/billing/invoice.ts",
        ],
        loaded,
      );
      expect(multi.lenses.map((l) => l.id).sort()).toEqual([
        "billing-compliance",
        "data-migration",
        "devops-infra",
        "qa-test-rigor",
        "security-auth",
      ]);
      expect(multi.specSliceSection).toContain("## Matched Specialist Lenses");
      expect(multi.specSliceSection).toContain("integer cents");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sliceSpecForTask attaches matched specialist lenses for infra/auth tasks and omits them for plain docs tasks", () => {
    const dir = makeTempDir("sdd-lenses-slice-");
    try {
      onboardProject(WORKSPACE_ROOT, {
        target: dir,
        name: "slice-lens",
        packs: ["backend-api"],
        runtimes: ["claude-code"],
      });
      const loaded = loadProject(dir);
      loaded.specMd = "# Spec\n## Assumptions\n- None\n- REQ-01: Secure auth\n- REQ-02: Readme\n";

      const authSlice = sliceSpecForTask(loaded, {
        id: "T-01",
        title: "Auth middleware",
        slice_type: "vertical_slice",
        seam: "verifyToken",
        status: "ready",
        blocked_by: [],
        output_paths: ["src/auth/verify.ts", "tests/verify.test.ts"],
        spec_refs: ["REQ-01"],
      });
      expect(authSlice.markdown).toContain("## Matched Specialist Lenses");
      expect(authSlice.markdown).toContain("security-auth");
      expect(authSlice.markdown).toContain("qa-test-rigor");

      const docSlice = sliceSpecForTask(loaded, {
        id: "T-02",
        title: "Docs",
        slice_type: "infra",
        seam: "readme",
        status: "ready",
        blocked_by: [],
        output_paths: ["README.md"],
        spec_refs: ["REQ-02"],
      });
      expect(docSlice.markdown).not.toContain("## Matched Specialist Lenses");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Stage 5 reviewer_standards receives matched lens pointers & pack checklists without extra LLM calls, and Box 3 lists activated lenses", async () => {
    const dir = makeTempDir("sdd-lenses-orch-");
    try {
      onboardProject(WORKSPACE_ROOT, {
        target: dir,
        name: "orch-lens",
        packs: ["data-engineering"],
        runtimes: ["claude-code"],
      });
      fs.mkdirSync(path.join(dir, "infra"), { recursive: true });
      fs.writeFileSync(path.join(dir, "infra/Dockerfile"), "FROM oven/bun:1.3\nUSER bun\n", "utf8");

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
          title: "Container build",
          slice_type: "infra",
          seam: "container",
          status: "done",
          blocked_by: [],
          output_paths: ["infra/Dockerfile"],
          spec_refs: ["REQ-01"],
        },
      ];
      fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

      const seenBriefs: WorkerBrief[] = [];
      const res = await runFactory({
        rootDir: dir,
        driverId: "mock",
        enforceStageGatekeepers: false,
        maxSteps: 10,
        mockHandler: (brief) => {
          seenBriefs.push(brief);
          return { ok: true, summary: "PASS", durationMs: 1 };
        },
      });

      expect(res.status).toBe("PAUSED_AT_GATE");
      const stdBrief = seenBriefs.find((b) => b.role === "reviewer_standards");
      expect(stdBrief).toBeDefined();
      expect(stdBrief!.objective).toContain("devops-infra");
      const checklist = stdBrief!.pointers.find((p) => p.includes("devops-platform-gates.md"));
      expect(checklist).toBe(".sdd/packs/devops-platform/checklists/devops-platform-gates.md");
      expect(fs.existsSync(path.join(dir, checklist!))).toBe(true);
      expect(stdBrief!.pointers.some((p) => p.includes("data-product-gates.md"))).toBe(true);
      // Preserves 2-call Stage 5 review budget (only reviewer_standards + reviewer_spec)
      expect(seenBriefs.filter((b) => b.stage === "validation").length).toBe(2);

      const loadedAfter = loadProject(dir);
      const pkg = buildApprovalPackage(dir, loadedAfter, {
        gateId: "gate_5_review",
        stage: "validation",
        escalatedBy: [],
        requiredApprovers: ["owner"],
      });
      const pkgMd = fs.readFileSync(path.join(dir, pkg.relativePath), "utf8");
      expect(pkgMd).toContain("Specialist Lenses Activated");
      expect(pkgMd).toContain("devops-infra");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a checklist is only pointed to when it is really inside the project or the framework", () => {
    const sandbox = fs.realpathSync(makeTempDir("sdd-lenses-confined-"));
    try {
      const dir = path.join(sandbox, "project");
      onboardProject(WORKSPACE_ROOT, { target: dir, name: "confined", packs: [], runtimes: ["claude-code"] });
      const outside = path.join(sandbox, "outside");
      fs.mkdirSync(outside);
      fs.mkdirSync(path.join(dir, "docs"));
      for (const file of [path.join(outside, "secret.md"), path.join(sandbox, "project-other.md"), path.join(dir, "docs/own.md")]) fs.writeFileSync(file, "x");
      fs.symlinkSync(path.join(outside, "secret.md"), path.join(dir, "docs/leaf.md"));
      fs.symlinkSync(outside, path.join(dir, "docs/folder"));
      fs.symlinkSync("own.md", path.join(dir, "docs/alias.md"));
      fs.symlinkSync("nowhere.md", path.join(dir, "docs/broken.md"));
      const own = ["docs/own.md", "./docs/own.md", "docs/alias.md"];
      const refused = [path.join(dir, "docs/own.md"), path.join(outside, "secret.md"), "C:\\secret.md", "../outside/secret.md", "../project-other.md", "docs/../../outside/secret.md", "..\\outside\\secret.md", "docs/leaf.md", "docs/folder/secret.md", "docs/broken.md", "docs/missing.md"];
      const ofFramework = "skills/packs/devops-platform/checklists/devops-platform-gates.md";
      const loaded = loadProject(dir);
      const pointers = (usesInstalledFramework: boolean, rootDir = dir) => {
        const project = { ...loaded, rootDir, usesInstalledFramework, config: { ...loaded.config, review_lenses: [{ id: "own", label: "Own", match_paths: [], invariants: ["r"], checklists: [...own, ...refused, ofFramework] }] } };
        return resolveSpecialistLenses([], project, ["own"]).checklistPointers;
      };
      const copied = ".sdd/packs/devops-platform/checklists/devops-platform-gates.md";
      expect(pointers(true)).toEqual(["docs/own.md", "docs/alias.md", copied]);
      expect(pointers(false)).toEqual(["docs/own.md", "docs/alias.md", path.relative(dir, path.join(FRAMEWORK_ROOT, ofFramework))]);
      // The project itself can be reached through a symlink
      fs.symlinkSync(dir, path.join(sandbox, "link"));
      expect(pointers(true, path.join(sandbox, "link"))).toEqual(["docs/own.md", "docs/alias.md", copied]);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
