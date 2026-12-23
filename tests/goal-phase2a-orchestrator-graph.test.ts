import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildBuiltinDataProductGraph, collectBuiltinContextGraph, renderRankedContextGraphSummary } from "../src/context-graph.ts";
import { type CoordinatorManagedOptions, runFactory } from "../src/factory/orchestrator.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { startFix } from "../src/fix.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

function write(dir: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
}

describe("Phase 2A managed edits", () => {
  const output = "src/total.ts";
  const other = "src/unapproved.ts";
  const goalContext = { label: "Goal contract", content: "Calculate totals in cents" };
  const lesson = "Preserve zero balances";
  let repo: string;
  let state: string;
  let previousState: string | undefined;
  let initiativeId: string | undefined;

  function git(...args: string[]) {
    const result = runCommand(["git", ...args], { cwd: repo });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }

  function commit() {
    git("add", "-A");
    git("commit", "-qm", "checkpoint", "--allow-empty");
    return git("rev-parse", "HEAD");
  }

  beforeEach(() => {
    previousState = process.env.SDD_GLOBAL_STATE_DIR;
    state = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-group-state-"));
    process.env.SDD_GLOBAL_STATE_DIR = state;
    repo = createTempStarterRepo("sdd-group-");
    git("init", "-qb", "goal/totals");
    git("config", "user.name", "Coordinator");
    git("config", "user.email", "coordinator@local");
    commit();
    const fix = startFix(repo, { what: goalContext.content });
    initiativeId = fix.id;
    const { context } = loadProject(repo, { initiativeId });
    context.gates.gate_5_review.status = "approved";
    write(repo, fix.contextPath, Bun.YAML.stringify(context, null, 2));
    commit();
  });

  afterEach(() => {
    if (previousState === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
    else process.env.SDD_GLOBAL_STATE_DIR = previousState;
    for (const dir of [repo, state]) fs.rmSync(dir, { recursive: true, force: true });
  });

  function run(
    answer: (b: WorkerBrief) => Partial<WorkerResult> | void,
    managed: Partial<CoordinatorManagedOptions>,
    reviewEveryPhase = false,
  ) {
    return runFactory({
      rootDir: repo, initiativeId, enforceStageGatekeepers: false, reviewEveryPhase,
      driver: {
        id: "mock",
        dispatch: async (brief) => ({ ok: true, summary: "ok", durationMs: 1, ...answer(brief) }),
      },
      coordinatorManaged: { goalRunId: "run-totals", onCheckpointCommit: commit, ...managed },
    });
  }

  const defect = (description: string): Partial<WorkerResult> => ({
    ok: false, summary: "blocked", failureKind: "defect",
    issues: [{ id: "B1", axis: "spec", severity: "blocking", description, evidence: output + ":1", status: "open" }],
  });

  test("a direct-fix cannot widen its initial scope through the brief", async () => {
    const result = await run((b) => {
      if (b.role !== "implementer") return;
      expect(b.outputPaths).toEqual([output]);
      b.outputPaths!.push(other);
      write(b.cwd, other, "outside\n");
    }, { approvedOutputPaths: [output] });
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "out-of-scope" } });
    expect(result.blockedReason).toContain(other);
    expect(git("log", "--merges", "--oneline")).toBe("");
  }, 60_000);

  for (const role of ["stage_reviewer", "reviewer_spec", "verifier"]) {
    test(`a direct-fix repair after ${role} keeps the approved scope after recording changed files`, async () => {
      let builds = 0;
      const result = await run((b) => {
        if (b.role === role) return defect("Wrong rounding");
        if (b.role !== "implementer") return;
        expect(b.outputPaths).toEqual([output, "tests/total.ts"]);
        expect(b.settledFindings).toContain(lesson);
        expect(b.inlineContext).toContainEqual(goalContext);
        write(b.cwd, ++builds === 1 ? output : other, "wrong\n");
      }, { approvedOutputPaths: [output, "tests/total.ts"], settledFindingsContext: [lesson], goalContext }, role === "stage_reviewer");
      expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "out-of-scope" } });
      expect(builds).toBe(2);
      expect(result.blockedReason).toContain(other);
      expect(fs.existsSync(path.join(repo, other))).toBe(false);
      expect(git("show", "HEAD:" + output)).toBe("wrong");
      if (role !== "stage_reviewer") expect(loadProject(repo, { initiativeId }).context.tasks[0].output_paths).toEqual([output]);
    }, 60_000);
  }

  test("dependency approval is exact for manifests and lockfiles at every depth", async () => {
    const files = ["package.json", "bun.lock", "app/package.json", "app/requirements-dev.txt", "app/Cargo.lock"];
    const result = await run((b) => {
      if (b.role === "implementer") for (const file of files) write(b.cwd, file, "{}\n");
    }, { dependencyGuard: { allowedManifestFiles: ["app/package.json", "app/*"] } });
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "out-of-scope" } });
    for (const file of files.filter((f) => f !== "app/package.json")) expect(result.blockedReason).toContain(`'${file}'`);
    expect(result.blockedReason).not.toContain("app/package.json");
    expect(git("log", "--merges", "--oneline")).toBe("");
  }, 60_000);

  test("an explicitly approved manifest can merge", async () => {
    const file = "app/package.json";
    const result = await run((b) => {
      if (b.role === "implementer") write(b.cwd, file, "{}\n");
    }, { dependencyGuard: { allowedManifestFiles: [file] } });
    expect(result.status).toBe("DONE");
    expect(git("show", "HEAD:" + file)).toBe("{}");
  }, 60_000);

  for (const limit of ["files", "lines", "missing base"]) {
    test(`cumulativeDiffBudget stops before merge for ${limit}`, async () => {
      const baseSha = limit === "missing base" ? "0".repeat(40) : git("rev-parse", "HEAD");
      write(repo, "src/prior.ts", "one\ntwo\n");
      const head = commit();
      let pending = "";
      const result = await run((b) => {
        if (b.role === "implementer") write(b.cwd, output, "three\n");
      }, {
        onCheckpointCommit: undefined,
        cumulativeDiffBudget: { baseSha, maxFiles: limit === "files" ? 1 : 2, maxLines: limit === "lines" ? 2 : 3 },
        savePendingEdit: (_, record) => { pending = record?.workDir ?? ""; },
      });
      expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "out-of-scope" } });
      expect(result.blockedReason).toContain("cumulativeDiffBudget");
      expect(result.blockedReason).toContain(limit === "missing base" ? "could not measure" : "2 files, 3 lines");
      expect(git("rev-parse", "HEAD")).toBe(head);
      expect(fs.existsSync(path.join(repo, output))).toBe(false);
      expect(fs.readFileSync(path.join(pending, output), "utf8")).toBe("three\n");
    }, 60_000);
  }

  function reviewBrief(cwd: string): WorkerBrief {
    return {
      role: "code_reviewer", stage: "pre_merge_review", model: "mock", effort: "medium", runId: "run-totals",
      cwd, workerPreamblePath: ".sdd/constitution.md", pointers: [], objective: "Review the diff",
      inlineContext: [{ label: "Diff", content: "ok" }], timeoutMs: 1000,
    };
  }

  for (const engine of ["direct-fix", "sdd-full"]) {
    test(`${engine} builders and code reviewers see the inline goal, only builders see prior findings`, async () => {
      if (engine === "sdd-full") {
        initiativeId = undefined;
        const { context } = loadProject(repo);
        context.stage = { ...context.stage, current: "implementation", status: "in_progress" };
        for (const id of ["gate_2_requirements", "gate_3_spec", "gate_4_plan", "gate_5_review"]) context.gates[id].status = "approved";
        context.tasks = [{
          id: "T-01", title: "Totals", slice_type: "vertical_slice", status: "ready", seam: "total",
          output_paths: [output], blocked_by: [], acceptance_criteria: ["ok"], spec_refs: [],
        }];
        write(repo, ".sdd/context.yaml", Bun.YAML.stringify(context, null, 2));
        commit();
      }
      const seen: WorkerBrief[] = [];
      const result = await run((b) => {
        seen.push(b);
        if (b.role === "implementer") write(b.cwd, output, "ok\n");
      }, {
        goalContext, settledFindingsContext: [lesson],
        preMergeReview: async (ctx) => {
          expect(ctx.goalContext).toEqual(goalContext);
          return ctx.dispatchReviewer(reviewBrief(ctx.workDir));
        },
      }, true);
      expect(result.status).toBe("DONE");
      const builder = seen.find((b) => b.role === "implementer")!;
      expect(builder.settledFindings).toContain(lesson);
      expect(builder.inlineContext).toContainEqual(goalContext);
      const reviewer = seen.find((b) => b.role === "code_reviewer")!;
      expect(reviewer.inlineContext).toEqual([{ label: "Diff", content: "ok" }, goalContext]);
      for (const b of seen.filter((b) => b.role !== "implementer")) expect(JSON.stringify(b)).not.toContain(lesson);
    }, 60_000);
  }

  test("only genuine open blockers are exported, sanitized and only after merge", async () => {
    const emitted: Array<{ summary: string; filePath?: string }> = [];
    let builds = 0;
    const result = await run((b) => {
      if (b.role === "implementer") write(b.cwd, output, `attempt ${++builds}\n`);
      if (b.role !== "code_reviewer") return;
      if (builds === 1) return { ok: false, failureKind: "timeout", error: "reviewer timed out" };
      if (builds === 2) return { ...defect("Partial response"), failureKind: "environment", error: "driver error" };
      if (builds === 3) return defect("Wrong\nrounding password=sensitive");
    }, {
      preMergeReview: async (ctx) => {
        const res = await ctx.dispatchReviewer(reviewBrief(ctx.workDir));
        // Like the goal engine, refuse on transport failures as well as defects.
        return { ...res, blockingFindings: res.ok ? [] : [res.issues?.[0].description ?? res.error ?? res.summary] };
      },
      onSettledBlockingFindings: (findings) => {
        expect(git("show", "HEAD:" + output)).toBe("attempt 4");
        emitted.push(...findings);
      },
    });
    expect(result.status).toBe("DONE");
    expect(emitted).toEqual([{ summary: "Wrong rounding password=[REDACTED]", filePath: output }]);
  }, 60_000);

  test("a custom reviewer can settle a blocker at the exact budget boundary without exporting failed reviews", async () => {
    let builds = 0;
    const emitted: Array<{ summary: string; filePath?: string }> = [];
    const result = await run((b) => {
      if (b.role === "implementer") write(b.cwd, output, `attempt ${++builds}\n`);
    }, {
      onCheckpointCommit: undefined,
      cumulativeDiffBudget: { baseSha: git("rev-parse", "HEAD"), maxFiles: 1, maxLines: 1 },
      preMergeReview: async () => {
        if (builds === 1) return { ok: false, summary: "Reviewer error" };
        if (builds === 2) return { ok: false, summary: "Unavailable", blockingFindings: ["Reviewer timed out"] };
        if (builds === 3) return { ok: false, summary: "blocked", blockingFindings: ["Wrong rounding"] };
        return { ok: true, summary: "ok" };
      },
      onSettledBlockingFindings: (findings) => { emitted.push(...findings); },
    });
    expect(result.status).toBe("DONE");
    expect(emitted).toEqual([{ summary: "Wrong rounding", filePath: output }]);
  }, 60_000);

  test("a pre-merge repair outside approved scope settles nothing", async () => {
    let builds = 0;
    const result = await run((b) => {
      if (b.role === "implementer") write(b.cwd, ++builds === 1 ? output : other, "wrong\n");
    }, {
      approvedOutputPaths: [output],
      preMergeReview: async () => ({ ok: false, summary: "blocked", blockingFindings: ["Wrong rounding"] }),
      onSettledBlockingFindings: () => { throw new Error("nothing merged"); },
    });
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "out-of-scope" } });
    expect(builds).toBe(2);
    expect(git("log", "--merges", "--oneline")).toBe("");
  }, 60_000);
});

describe("pinned context graph", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-pinned-"));
    write(dir, "src/сума.ts", [
      "// REQ-01. Update user_settings from some_source.",
      'export function invoiceTotal() { return "SELECT * FROM invoice_lines"; }',
      'export const help = "Update the totals from another_source";',
    ].join("\n"));
    write(dir, "spec.md", "REQ-01: Update settings. Join another_table. SELECT * FROM fake_table");
    write(dir, ".sdd/adr/001-currency.md", "Use cents");
    write(dir, "contracts/totals.yaml", "description: Update a balance from raw_noise\nquery: SELECT * FROM ledger\n");
    write(dir, "db.sql", [
      "-- Update a from wrong_table", "/* SELECT * FROM fake_comment */",
      "UPDATE for SET total = 0; SELECT * FROM it JOIN a; CREATE TABLE totals (total INTEGER);",
      "UPDATE totals SET total = 1;",
    ].join("\n"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("collection is deterministic, ignores prose and writes nothing, while the live builder persists its snapshot", () => {
    const entries = () => fs.readdirSync(dir, { recursive: true }).sort();
    const before = entries();
    const graph = collectBuiltinContextGraph(dir);
    expect(graph.generated_at).toBe("");
    expect(graph.root_dir).toBe(".");
    expect(JSON.stringify(graph)).not.toContain(dir);
    expect(graph.nodes.filter((n) => n.kind === "table").map((n) => n.label)).toEqual(["invoice_lines", "ledger", "totals"]);
    expect(graph.nodes.map((n) => n.id)).toEqual(graph.nodes.map((n) => n.id).sort());
    expect(JSON.stringify(collectBuiltinContextGraph(dir))).toBe(JSON.stringify(graph));
    expect(entries()).toEqual(before);
    const live = buildBuiltinDataProductGraph(dir);
    expect(live.root_dir).toBe(dir);
    expect(Date.parse(live.generated_at)).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, ".sdd/graph/context-graph.json"), "utf8"))).toEqual(live);
    expect(fs.existsSync(path.join(dir, ".sdd/graph/summary.md"))).toBe(true);
    expect(collectBuiltinContextGraph(dir)).toEqual(graph);
  });

  test("ranking is stable across input order and respects every UTF-8 boundary", () => {
    const graph = collectBuiltinContextGraph(dir);
    const query = "invoice total";
    const full = renderRankedContextGraphSummary(graph, query);
    expect(full.markdown.split("\n")[0]).toContain("invoiceTotal");
    expect(full.includedNodes).toBe(graph.nodes.length);
    expect(full.totalNodes).toBe(graph.nodes.length);
    const reversed = { ...graph, nodes: [...graph.nodes].reverse(), edges: [...graph.edges].reverse() };
    expect(renderRankedContextGraphSummary(reversed, query)).toEqual(full);
    expect(renderRankedContextGraphSummary(graph, "").markdown.split("\n")[0]).toContain("src/сума.ts");
    for (const cap of [0, 1, 9, 23, 32, 42, 64, 128, 255, 4096]) {
      const summary = renderRankedContextGraphSummary(graph, query, cap);
      expect(summary).toEqual(renderRankedContextGraphSummary(collectBuiltinContextGraph(dir), query, cap));
      expect(Buffer.byteLength(summary.markdown, "utf8")).toBeLessThanOrEqual(cap);
      expect(summary.markdown).not.toContain("\uFFFD");
      expect(summary.digest).toBe(createHash("sha256").update(summary.markdown, "utf8").digest("hex"));
      expect(summary.includedNodes).toBe(summary.markdown.split("\n").filter(Boolean).length);
    }
  });
});
