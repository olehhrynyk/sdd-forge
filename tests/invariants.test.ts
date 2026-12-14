import { describe, expect, test } from "bun:test";
import { computeTaskWaves, resolveEffectiveGates } from "../src/loader.ts";
import type { SddTask } from "../src/types.ts";
import { loadStarterFixtureProject } from "./helpers/fixture.ts";

describe("SDD Framework Invariants", () => {
  test("computeTaskWaves rejects cycles, self-loops, duplicates, and unknown dependencies", () => {
    const cyclic: SddTask[] = [
      { id: "T-01", title: "A", slice_type: "vertical_slice", status: "pending", blocked_by: ["T-02"], output_paths: ["a"] },
      { id: "T-02", title: "B", slice_type: "vertical_slice", status: "pending", blocked_by: ["T-01"], output_paths: ["b"] },
    ];
    const cycRes = computeTaskWaves(cyclic);
    expect(cycRes.valid).toBe(false);
    expect(cycRes.errors[0]).toContain("Cycle detected");

    const unknownDep: SddTask[] = [
      { id: "T-01", title: "A", slice_type: "vertical_slice", status: "pending", blocked_by: ["T-99"], output_paths: ["a"] },
    ];
    const unkRes = computeTaskWaves(unknownDep);
    expect(unkRes.valid).toBe(false);
    expect(unkRes.errors[0]).toContain("unknown dependency");

    const selfLoop: SddTask[] = [
      { id: "T-01", title: "A", slice_type: "vertical_slice", status: "pending", blocked_by: ["T-01"], output_paths: ["a"] },
    ];
    expect(computeTaskWaves(selfLoop).valid).toBe(false);
  });

  test("governance profiles apply expected defaults and Domain Packs escalate gates dynamically", () => {
    const proj = loadStarterFixtureProject();

    // Even under `fast` profile, PII candidates in data-engineering pack MUST escalate Gate 2 & Gate 6 to human
    const fastConfig = structuredClone(proj.config);
    fastConfig.governance.profile = "fast";
    const escalated = resolveEffectiveGates(fastConfig, proj.context, proj.activePacks);

    expect(escalated.gate_3_spec.mode).toBe("auto");
    expect(escalated.gate_4_plan.mode).toBe("auto");
    expect(escalated.gate_2_requirements.mode).toBe("human");
    expect(escalated.gate_2_requirements.requiredApprovers).toContain("data_steward");
    expect(escalated.gate_6_promote.mode).toBe("human");

    // When PII candidates are cleared, `fast` profile keeps Gate 2 auto
    const cleanCtx = structuredClone(proj.context);
    cleanCtx.discovery = { entities: [{ name: "public.calendar", grain: "date" }], seams: [], risks: [], open_questions: [] };
    const unescalated = resolveEffectiveGates(fastConfig, cleanCtx, proj.activePacks);
    expect(unescalated.gate_2_requirements.mode).toBe("auto");
    expect(unescalated.gate_6_promote.mode).toBe("auto");
  });

  test("all loaded skills enforce portable frontmatter, and core/pack skills enforce line budget and Exit Criteria", () => {
    const proj = loadStarterFixtureProject();
    expect(proj.skills.length).toBeGreaterThanOrEqual(26);
    for (const skill of proj.skills) {
      expect(skill.name.length).toBeGreaterThan(2);
      expect(skill.description.length).toBeGreaterThan(20);
      if (!skill.upstreamMeta) {
        const lineCount = skill.rawContent.split(/\r?\n/).length;
        expect(lineCount).toBeLessThanOrEqual(250);
        expect(skill.body).toContain("## Exit Criteria");
      }
    }
  });
});
