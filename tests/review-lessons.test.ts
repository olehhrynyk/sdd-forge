import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { buildSparsePrompt } from "../src/factory/drivers/index.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { listSettledFindings } from "../src/factory/reliability.ts";
import { REPAIR_IT_ELSEWHERE, SETTLE_COMPLETELY } from "../src/factory/review-rules.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { startFix } from "../src/fix.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";
import { goodFix, makeRepo, removeTempDirs, run, tempDirs, write } from "./helpers/small-fix.ts";

afterEach(removeTempDirs);

const FINDING = { id: "W-1", axis: "standards", severity: "blocking", description: "Null keys are not guarded", evidence: "src/keys.ts:12", status: "open" } as const;
const said = (briefs: WorkerBrief[], stage: string) => briefs.filter((b) => b.role === "implementer" && b.stage.startsWith(stage));

/** Three tasks, one after the other. `review` answers for the reviewers. */
async function runWaves(review: (brief: WorkerBrief) => WorkerResult | undefined) {
  const dir = createTempStarterRepo("sdd-lessons-");
  tempDirs.push(dir);
  const { config } = loadProject(dir);
  config.factory = { ...config.factory, driver: "mock", worktree_isolation: false, review_every_phase: true, vcs: { provider: "disabled" } };
  write(dir, ".sdd/config.yaml", Bun.YAML.stringify(config, null, 2));
  const briefs: WorkerBrief[] = [];
  const result = await runFactory({
    rootDir: dir,
    driverId: "mock",
    autonomyRung: "full-autopilot",
    enforceStageGatekeepers: false,
    verifyOutputFilesOnDisk: false,
    mockHandler: (brief) => (briefs.push(brief), review(brief) ?? { ok: true, summary: "PASS", durationMs: 1, issues: [] }),
  });
  return { dir, result, briefs };
}

describe("What a reviewer found once", () => {
  test("is told to the builders of later waves, and to nobody before", async () => {
    let found = false;
    const { result, briefs } = await runWaves((brief) => {
      if (found || brief.stage !== "phase_review:wave_1") return undefined;
      found = true;
      return { ok: false, summary: "no", durationMs: 1, issues: [{ ...FINDING }] };
    });
    expect(result.status).toBe("DONE");
    const [first, ...later] = said(briefs, "implementation");
    expect(first.settledFindings).toEqual([]);
    expect(buildSparsePrompt(first)).not.toContain("Reviewers rejected this");
    expect(later.length).toBeGreaterThan(0);
    for (const brief of later) {
      expect(brief.settledFindings).toEqual(["Null keys are not guarded (src/keys.ts:12)"]);
      expect(buildSparsePrompt(brief)).toContain("do not make the same mistakes in yours:\n- Null keys are not guarded (src/keys.ts:12)");
    }
  }, 30_000);

  test("is kept short, once each, and only for its own change", () => {
    const dir = createTempStarterRepo("sdd-lessons-");
    tempDirs.push(dir);
    const line = (entry: Record<string, unknown>) => JSON.stringify({ initiative_id: "mine", found_in: "wave_1", ...entry });
    const many = Array.from({ length: 12 }, (_, i) => line({ description: `Finding ${i}` }));
    write(
      dir,
      ".sdd/audit/resolved-issues.jsonl",
      [
        ...many,
        many[11],
        line({ initiative_id: "other", description: "Of another change" }),
        line({ found_in: undefined, description: "About a document, or a failed test" }),
        "not json",
        line({ description: `Shows ann@example.com ${"x".repeat(400)}` }),
        "",
      ].join("\n"),
    );
    const found = listSettledFindings(dir, "mine");
    expect(found.slice(0, 9)).toEqual(Array.from({ length: 9 }, (_, i) => `Finding ${i + 3}`));
    expect(found).toHaveLength(10);
    expect(found[9]).toStartWith("Shows [REDACTED_EMAIL] xxx");
    expect(found[9].length).toBeLessThanOrEqual(300);
    expect(listSettledFindings(dir, "nobody")).toEqual([]);
  });
});

describe("Whoever repairs a finding", () => {
  test("between waves gets each one with its place, a test that has to fail first, and a look at the other files", async () => {
    let found = false;
    const { briefs } = await runWaves((brief) => {
      if (found || brief.stage !== "phase_review:wave_1") return undefined;
      found = true;
      return { ok: false, summary: "no", durationMs: 1, issues: [{ ...FINDING }, { ...FINDING, id: "W-2", description: "Dates are not checked", evidence: "" }] };
    });
    const [repair] = said(briefs, "wave_fix");
    expect(repair.objective).toContain("\n1. [W-1] Null keys are not guarded (evidence: src/keys.ts:12)\n2. [W-2] Dates are not checked");
    expect(repair.objective).toContain(`${SETTLE_COMPLETELY} ${REPAIR_IT_ELSEWHERE}`);
  }, 30_000);

  test("of a small fix does not go looking for more", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    let reviews = 0;
    const { briefs } = await run(dir, id, (cwd, brief) => (brief.stage === "fix_cycle" ? write(cwd, "src/round.ts", "export {};\n") : goodFix(cwd)), {
      review: (brief) => (brief.role === "reviewer_spec" && ++reviews === 1 ? { ok: false, issues: [{ ...FINDING, axis: "spec", evidence: "src/total.ts:2" }] } : {}),
    });
    const [repair] = said(briefs, "fix_cycle");
    expect(repair.objective).toContain(SETTLE_COMPLETELY);
    expect(repair.objective).not.toContain(REPAIR_IT_ELSEWHERE);
    expect(repair.objective).toContain("with the smallest change that settles them");
  }, 30_000);
});
