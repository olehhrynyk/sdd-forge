import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateStageGate } from "../src/gatekeeper.ts";
import { loadProject } from "../src/loader.ts";
import { onboardProject } from "../src/onboard.ts";
import { checkTestIntegrity } from "../src/test-integrity-check.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("IMP-007: High-Confidence Test-Integrity Guard (Stage 5 Review)", () => {
  test("detects focused directives, constant tautologies, and unwaived skips in JS/TS and Python tests while skipping non-test files", () => {
    // Non-test file bypass
    const nonTest = checkTestIntegrity("src/app.ts", "test.only('x', () => { expect(true).toBe(true); });");
    expect(nonTest.isTestFile).toBe(false);
    expect(nonTest.ok).toBe(true);

    // JS/TS positive findings
    const jsDirty = `
import { test, expect } from "bun:test";
test.only("focused", () => {
  expect(true).toBe(true);
});
test.skip("unwaived skip", () => {});
test.skip("waived #42 skip", () => {});
`;
    const jsRes = checkTestIntegrity("tests/sample.test.ts", jsDirty);
    expect(jsRes.ok).toBe(false);
    expect(jsRes.errors.map((e) => e.rule)).toEqual(["test-focused-only", "test-constant-tautology"]);
    expect(jsRes.warnings.map((w) => w.rule)).toEqual(["test-unwaived-skip"]);
    expect(jsRes.warnings[0].line).toBe(6); // line 7 has #42 waiver and must not warn

    // Python positive findings + waiver immunity
    const pyDirty = `
import pytest

@pytest.mark.skip
def test_unwaived():
    assert True

@pytest.mark.skip(reason="REQ-12 pending upstream fix")
def test_waived():
    assert 2 + 2 == 4
`;
    const pyRes = checkTestIntegrity("tests/test_pipeline.py", pyDirty);
    expect(pyRes.ok).toBe(false);
    expect(pyRes.errors.map((e) => e.rule)).toEqual(["test-constant-tautology"]);
    expect(pyRes.warnings.map((w) => w.rule)).toEqual(["test-unwaived-skip"]);
  });

  test("stateful lexer ignores multiline template strings, escaped quotes, regex literals, comments, and Python triple strings", () => {
    const jsFixtures = `
// test.only("commented out")
/* expect(true).toBe(true) */
const re = /test\\.only\\(|expect\\(1\\)\\.toBe\\(1\\)/;
const fixture = \`
  test.only("inside multiline template", () => {
    expect(1).toBe(1);
    const s = "escaped \\" expect(true).toBe(true)";
  });
\`;
const x = 42;
expect(x).toBe(42);
`;
    const jsRes = checkTestIntegrity("tests/lexer.test.ts", jsFixtures);
    expect(jsRes.ok).toBe(true);
    expect(jsRes.errors).toEqual([]);
    expect(jsRes.warnings).toEqual([]);

    const pyFixtures = `
"""
@pytest.mark.skip
def test_fake():
    assert True
"""
# assert True
def test_real():
    assert len("abc") == 3
`;
    const pyRes = checkTestIntegrity("tests/test_lexer.py", pyFixtures);
    expect(pyRes.ok).toBe(true);
    expect(pyRes.errors).toEqual([]);
    expect(pyRes.warnings).toEqual([]);
  });

  test("self-dogfooding: scanning every existing tests/*.test.ts in this repository produces zero false-positive errors", () => {
    const testsDir = path.join(WORKSPACE_ROOT, "tests");
    const testFiles = fs.readdirSync(testsDir).filter((f) => f.endsWith(".test.ts")).sort();
    expect(testFiles.length).toBeGreaterThan(20);
    for (const file of testFiles) {
      const content = fs.readFileSync(path.join(testsDir, file), "utf8");
      const res = checkTestIntegrity(`tests/${file}`, content);
      expect(res.errors).toEqual([]);
    }
  });

  test("integrates into evaluateStageGate(..., 'review') and honors per-rule overrides & enabled=false", () => {
    const projDir = makeTempDir("sdd-test-int-gate-");
    try {
      onboardProject(WORKSPACE_ROOT, {
        target: projDir,
        name: "ti-gate-demo",
        packs: ["backend-api"],
        runtimes: ["claude-code"],
      });
      fs.mkdirSync(path.join(projDir, "tests"), { recursive: true });
      fs.writeFileSync(
        path.join(projDir, "tests/api.test.ts"),
        'import { test, expect } from "bun:test";\ntest.only("bad", () => { expect(1).toBe(1); });\n',
        "utf8",
      );

      const loaded = loadProject(projDir);
      loaded.context.tasks = [
        {
          id: "T-01",
          title: "API test",
          slice_type: "vertical_slice",
          status: "done",
          blocked_by: [],
          output_paths: ["tests/api.test.ts"],
        },
      ];

      const failRes = evaluateStageGate(loaded, "review", { verifyOutputFilesOnDisk: true });
      expect(failRes.ok).toBe(false);
      expect(failRes.failures.some((f) => f.includes("test-focused-only"))).toBe(true);
      expect(failRes.failures.some((f) => f.includes("test-constant-tautology"))).toBe(true);

      // Disabled via config passes cleanly
      loaded.config.quality_checks = {
        ...(loaded.config.quality_checks ?? {}),
        test_integrity: { enabled: false },
      };
      const disabledRes = evaluateStageGate(loaded, "review", { verifyOutputFilesOnDisk: true });
      expect(disabledRes.failures.some((f) => f.includes("Test integrity"))).toBe(false);
    } finally {
      fs.rmSync(projDir, { recursive: true, force: true });
    }
  });
});
