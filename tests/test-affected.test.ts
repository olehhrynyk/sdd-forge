import { describe, expect, test } from "bun:test";
import { selectAffectedTests } from "../scripts/test-affected.ts";

describe("scripts/test-affected.ts", () => {
  test("selects transitive test dependents for a changed source file", () => {
    const res = selectAffectedTests({ changedFiles: ["src/goal/mode-a.ts"] });
    expect(res.tests).toContain("tests/goal-phase2b-slice3-modea-e2e.test.ts");
    expect(res.tests.length).toBeLessThan(80);
  });

  test("filters slow E2E suites when noE2e is set", () => {
    const withE2e = selectAffectedTests({ changedFiles: ["src/goal/mode-a.ts"], noE2e: false });
    const fast = selectAffectedTests({ changedFiles: ["src/goal/mode-a.ts"], noE2e: true });
    expect(withE2e.tests).toContain("tests/goal-phase2b-slice3-modea-e2e.test.ts");
    expect(fast.tests).not.toContain("tests/goal-phase2b-slice3-modea-e2e.test.ts");
  });

  test("falls back to all tests on global triggers like package.json", () => {
    const res = selectAffectedTests({ changedFiles: ["package.json"] });
    expect(res.reason).toContain("global trigger");
    expect(res.tests.length).toBeGreaterThan(100);
  });

  test("returns empty list when no files changed", () => {
    const res = selectAffectedTests({ changedFiles: [] });
    expect(res.tests).toEqual([]);
  });
});
