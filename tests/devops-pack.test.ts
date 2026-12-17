import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject } from "../src/compiler.ts";
import { evaluateStageGate } from "../src/gatekeeper.ts";
import { loadProject, resolveEffectiveGates } from "../src/loader.ts";
import { checkOnboardingPrereqs, onboardProject } from "../src/onboard.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("IMP-006: Opt-In devops-platform Domain Pack", () => {
  test("onboards, compiles sdd-infra-scan & sdd-deploy-verify across all 3 runtimes, validates schemas, and stays drift-free", () => {
    const dir = makeTempDir("sdd-devops-pack-");
    try {
      const res = onboardProject(WORKSPACE_ROOT, {
        target: dir,
        name: "k8s-platform-stack",
        title: "K8s Platform Stack",
        packs: ["devops-platform"],
        runtimes: "all",
      });

      expect(res.ok).toBe(true);
      expect(res.schemaValidation.ok).toBe(true);
      expect(res.prereqs.some((p) => p.tool === "hadolint")).toBe(true);
      expect(res.prereqs.some((p) => p.tool === "actionlint")).toBe(true);
      expect(res.prereqs.some((p) => p.tool === "tflint")).toBe(true);

      // Non-devops projects must NOT advertise hadolint/actionlint/tflint
      const defaultPrereqs = checkOnboardingPrereqs(["data-engineering"]);
      expect(defaultPrereqs.some((p) => p.tool === "hadolint")).toBe(false);

      // Compiled across Claude Code, Codex, and Antigravity
      expect(fs.existsSync(path.join(dir, ".claude/skills/sdd-infra-scan/SKILL.md"))).toBe(true);
      expect(fs.existsSync(path.join(dir, ".agents/skills/sdd-deploy-verify/SKILL.md"))).toBe(true);
      expect(fs.existsSync(path.join(dir, ".agent/skills/sdd-deploy-verify/SKILL.md"))).toBe(true);

      const drift = compileProject({ rootDir: dir, checkOnly: true });
      expect(drift.ok).toBe(true);
      expect(drift.drifted).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces devops-platform mandatory_topics, required_sections, and gate_escalations without modifying unrelated projects", () => {
    const dir = makeTempDir("sdd-devops-gates-");
    try {
      onboardProject(WORKSPACE_ROOT, {
        target: dir,
        name: "ci-infra",
        packs: ["devops-platform"],
        runtimes: ["claude-code"],
      });

      const loaded = loadProject(dir);
      expect(loaded.activePacks.map((p) => p.id)).toEqual(["devops-platform"]);

      // Interviewer enforces devops-platform mandatory topics
      const intRes = evaluateStageGate(loaded, "interviewer");
      expect(intRes.ok).toBe(false);
      expect(intRes.failures.some((f) => f.includes("image_pinning_and_supply_chain"))).toBe(true);
      expect(intRes.failures.some((f) => f.includes("least_privilege_iam_and_secrets"))).toBe(true);

      // Spec enforces devops-platform required sections
      loaded.specMd = "# Spec\n## Assumptions\n- None\n## Public Testing Seams\n- CLI\n- REQ-01: Deploy safely\n";
      const specRes = evaluateStageGate(loaded, "spec");
      expect(specRes.ok).toBe(false);
      expect(specRes.failures.some((f) => f.includes("Runtime & Supply Chain Pinning"))).toBe(true);

      // Gate escalations fire cleanly on auth_boundary_changed / breaking_contract_change
      loaded.config.governance.profile = "fast";
      loaded.context.discovery = {
        entities: [{ name: "ci-workflow" }],
        seams: [],
        risks: [
          { description: "Changes IAM auth boundary for deployment workflow" },
          { description: "Introduces breaking topology change for ingress" },
        ],
        open_questions: [],
      };
      const effGates = resolveEffectiveGates(loaded.config, loaded.context, loaded.activePacks);
      expect(effGates.gate_5_review.mode).toBe("human");
      expect(effGates.gate_5_review.requiredApprovers).toContain("security_reviewer");
      expect(effGates.gate_3_spec.mode).toBe("human");
      expect(effGates.gate_3_spec.requiredApprovers).toContain("platform_engineer");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
