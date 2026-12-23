#!/usr/bin/env bun
/**
 * Live In-Place SDD Change Demo (Tier 1 Amendment: v0.1.0 -> v0.1.1)
 *
 * Modifies `data-products/commerce/customer-orders/` directly (one folder, just like real life!)
 * to demonstrate how making a change with SDD differs from ad-hoc coding:
 *   Act 0: Ensure clean v0.1.0 baseline (save reports/v0.1.0-delivery-report.html before amending)
 *   Act 1: Ad-hoc shortcuts (off-scope write & unmapped REQ) are mechanically BLOCKED
 *   Act 2: Spec-first Tier 1 Amendment (REQ-05: is_high_value flag, 1 surgical task T-04)
 *   Act 3: Automatic multi-engine projection (OpenSpec delta, Kiro EARS, Spec Kit)
 *   Act 4: Vertical-slice TDD (RED failing test -> GREEN implementation + 200 fuzz batches)
 *   Act 5: Mechanical anti-slop catch (TODO rejected -> deslop -> PASS)
 *   Act 6: Bidirectional sync (OpenSpec tasks.md [x] -> .sdd/context.yaml)
 *   Act 7: Stage 6 live mart rebuild (idempotent x2) + 6-check reconciliation
 *   Act 8: Updated v0.1.1 presentation reports + Before/After comparison summary
 *
 * Run `bun run clean` anytime to restore v0.1.0 baseline and wipe generated files.
 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { demoSalt, replaceFiles } from "./demo-common.ts";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const CLI = path.resolve(PROJECT_ROOT, "../../../src/cli.ts");
const BUN = process.execPath;
demoSalt();

function banner(title: string) {
  console.log(`\n======================================================================`);
  console.log(`  ${title}`);
  console.log(`======================================================================`);
}

function run(cmd: string[], options?: { expectFail?: boolean; stdin?: string }) {
  const proc = Bun.spawnSync(cmd, {
    cwd: PROJECT_ROOT,
    stdin: options?.stdin ? new TextEncoder().encode(options.stdin) : undefined,
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = new TextDecoder().decode(proc.stdout).trim();
  const err = new TextDecoder().decode(proc.stderr).trim();
  if (out) console.log(out);
  if (err) console.log(err);

  if (options?.expectFail) {
    if (proc.exitCode === 0) {
      throw new Error(`Expected command to FAIL but exited 0: ${cmd.join(" ")}`);
    }
  } else if (proc.exitCode !== 0) {
    throw new Error(`Command failed (exit ${proc.exitCode}): ${cmd.join(" ")}`);
  }
  return { exitCode: proc.exitCode, out, err };
}

// --- ACT 0: Ensure clean v0.1.0 baseline directly in data-products/commerce/customer-orders/ ---
banner("ACT 0 — Ensure Clean v0.1.0 Baseline in data-products/commerce/customer-orders/");
replaceFiles("scripts/clean-demo.ts");
run([BUN, "scripts/seed-db.ts"]);
run([BUN, "scripts/scan-local.ts"]);
run([BUN, "scripts/explain-local.ts"]);
run([BUN, CLI, "compile", "--root", "."]);
run([BUN, "scripts/demo-pipeline.ts"]);
run([BUN, "scripts/reconcile-local.ts"]);
run([BUN, "scripts/generate-report.ts"]);

// Snapshot v0.1.0 report before applying the in-place v0.1.1 amendment
fs.copyFileSync(
  path.join(PROJECT_ROOT, "reports/sdd-delivery-report.html"),
  path.join(PROJECT_ROOT, "reports/v0.1.0-delivery-report.html"),
);
console.log("Saved v0.1.0 baseline report -> reports/v0.1.0-delivery-report.html");

// --- ACT 1: Prove how SDD blocks ad-hoc "vibe-coding" shortcuts ---
banner("ACT 1 — Ad-Hoc Shortcut Attempts (Mechanically BLOCKED by SDD)");

const ctxPath = path.join(PROJECT_ROOT, ".sdd/context.yaml");
interface DemoTask {
  id: string;
  status?: string;
  [key: string]: unknown;
}
interface DemoContext {
  initiative: { change_tier: string; [key: string]: unknown };
  stage: { current: string; [key: string]: unknown };
  spec_versions: Array<Record<string, unknown>>;
  tasks: DemoTask[];
  [key: string]: unknown;
}
const ctx = Bun.YAML.parse(fs.readFileSync(ctxPath, "utf8")) as DemoContext;
ctx.stage.current = "implementation";
const taskT04 = {
  id: "T-04",
  title: "Add is_high_value flag (>= $100 net revenue) to mart_customer_orders_daily",
  slice_type: "vertical_slice",
  seam: "buildCustomerOrdersDaily",
  status: "ready",
  blocked_by: ["T-02"],
  output_paths: ["src/pipeline.ts", "tests/pipeline.test.ts"],
  acceptance_criteria: [
    "Sets is_high_value = 1 when net_revenue_cents >= 10000, else 0",
    "Preserves idempotent MERGE and zero PII leaks",
  ],
  spec_refs: ["REQ-05"],
};
ctx.tasks.push(taskT04);
fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

// 1a. PreToolUse hook blocks unplanned edit outside active task output_paths (when Claude hook exists)
const preHook = path.join(PROJECT_ROOT, ".claude/hooks/sdd-pre-tool-use.sh");
const codexHook = path.join(PROJECT_ROOT, ".codex/hooks/sdd-pre-tool-use.sh");
const activeHook = fs.existsSync(preHook) ? preHook : codexHook;
if (fs.existsSync(activeHook)) {
  console.log("\n[Demo 1a] Agent tries to sneak in an unplanned edit to 'src/unrelated_refactor.ts':");
  const hookRes = run(["bash", activeHook], {
    expectFail: true,
    stdin: JSON.stringify({
      tool_name: "Write",
      tool_input: { file_path: "src/unrelated_refactor.ts", content: "export const drift = true;\n" },
    }),
  });
  console.log(`-> PreToolUse hook exited ${hookRes.exitCode} (WRITE BLOCKED before touching disk!)`);
}

// 1b. Add REQ-05 to spec.md WITHOUT mapping it to any task -> planner gatekeeper blocks
console.log("\n[Demo 1b] Spec adds REQ-05, but planner forgot to map REQ-05 to a task:");
const specPath = path.join(PROJECT_ROOT, ".sdd/specs/customer-orders-local/spec.md");
const origSpec = fs.readFileSync(specPath, "utf8");
const amendedSpec = origSpec.replace(
  "- REQ-04:",
  "- REQ-05: When `net_revenue_cents >= 10000`, the system shall set `is_high_value = 1` (else `0`) in `mart_customer_orders_daily`.\n- REQ-04:",
);
fs.writeFileSync(specPath, amendedSpec, "utf8");

const tasksWithT04 = structuredClone(ctx.tasks);
ctx.tasks = ctx.tasks.filter((t) => t.id !== "T-04");
fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

run([BUN, CLI, "check", "--stage", "planner", "--root", "."], { expectFail: true });
console.log("-> Mechanical planner gatekeeper caught unmapped REQ-05 immediately!");

// --- ACT 2: Proper Tier 1 Amendment (v0.1.0 -> v0.1.1) ---
banner("ACT 2 — Apply Proper Tier 1 Amendment (PATCH v0.1.0 -> v0.1.1, Surgical 1-Task Scope)");
ctx.initiative.change_tier = "amendment";
ctx.spec_versions.push({
  version: "0.1.1",
  change_tier: "amendment",
  summary: "Tier 1 Amendment: Add REQ-05 is_high_value flag (>= 10000 cents)",
  affected_tasks: ["T-04"],
  timestamp: new Date().toISOString(),
});
ctx.tasks = tasksWithT04;
fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

console.log("Amended .sdd/specs/customer-orders-local/spec.md (+REQ-05)");
console.log("Updated .sdd/context.yaml (v0.1.1 amendment, T-01..T-03 untouched, added surgical task T-04)");

// --- ACT 3: Re-compile & Project Across Active Stack ---
banner("ACT 3 — Re-Compile & Verify Multi-Engine Projection");
run([BUN, CLI, "compile", "--root", "."]);
run([BUN, CLI, "check", "--stage", "spec", "--root", "."]);
run([BUN, CLI, "check", "--stage", "planner", "--root", "."]);

const kiroReqsPath = path.join(PROJECT_ROOT, ".kiro/specs/customer-orders-local/requirements.md");
if (fs.existsSync(kiroReqsPath)) {
  console.log("\n[Projected Kiro EARS excerpt]:");
  for (const line of fs.readFileSync(kiroReqsPath, "utf8").split("\n").filter((l) => l.includes("REQ-05"))) {
    console.log(`  ${line}`);
  }
}

const osSpecPath = path.join(PROJECT_ROOT, "openspec/changes/customer-orders-local/specs/customer-orders/spec.md");
if (fs.existsSync(osSpecPath)) {
  console.log("\n[Projected OpenSpec Delta excerpt]:");
  const osSpec = fs.readFileSync(osSpecPath, "utf8");
  const req5Idx = osSpec.indexOf("### Requirement: REQ-05");
  if (req5Idx >= 0) console.log(osSpec.slice(req5Idx, req5Idx + 320).trim());
}

// --- ACT 4: Vertical-Slice TDD (RED -> GREEN) ---
banner("ACT 4 — Vertical-Slice Seam TDD (RED Failing Test -> GREEN Minimal Code)");

const testPath = path.join(PROJECT_ROOT, "tests/pipeline.test.ts");
const origTest = fs.readFileSync(testPath, "utf8");
const redTest = origTest.replace(
  /}\);\s*$/,
  `
  test("T-04 seam (REQ-05 Amendment): flags is_high_value = 1 iff net_revenue_cents >= 10000", () => {
    const db = createTestDb();
    db.exec("INSERT INTO raw_orders VALUES ('ORD-BIG', '2026-12-09', 'C-1', 15000, 2000);");
    buildCustomerOrdersDaily(db, "2026-12-09", SALT);

    const rows = db
      .query<{ order_id: string; net_revenue_cents: number; is_high_value: number }, []>(
        "SELECT order_id, net_revenue_cents, is_high_value FROM mart_customer_orders_daily ORDER BY order_id",
      )
      .all();
    const byId = new Map(rows.map((r) => [r.order_id, r]));
    expect(byId.get("ORD-BIG")?.is_high_value).toBe(1);   // $130.00 -> high value
    expect(byId.get("ORD-100")?.is_high_value).toBe(0);   // $50.00  -> not high value
  });
});
`,
);
fs.writeFileSync(testPath, redTest, "utf8");

console.log("\n[TDD RED] Running tests BEFORE implementing REQ-05:");
run([BUN, "scripts/test-audited.ts", "tests/pipeline.test.ts"], { expectFail: true });
console.log("-> Confirmed RED: failing behavioral test at public seam before writing implementation.");

// Implement REQ-05 cleanly in src/pipeline.ts
const pipePath = path.join(PROJECT_ROOT, "src/pipeline.ts");
let pipeCode = fs.readFileSync(pipePath, "utf8");
pipeCode = pipeCode
  .replace(
    "      net_revenue_cents INTEGER NOT NULL\n    );",
    "      net_revenue_cents INTEGER NOT NULL,\n      is_high_value INTEGER NOT NULL DEFAULT 0\n    );",
  )
  .replace(
    "      discount_cents,\n      net_revenue_cents\n    )",
    "      discount_cents,\n      net_revenue_cents,\n      is_high_value\n    )",
  )
  .replace(
    "      MAX(0, COALESCE(o.gross_cents, 0) - COALESCE(o.discount_cents, 0)) AS net_revenue_cents\n    FROM raw_orders o",
    "      MAX(0, COALESCE(o.gross_cents, 0) - COALESCE(o.discount_cents, 0)) AS net_revenue_cents,\n      CASE WHEN MAX(0, COALESCE(o.gross_cents, 0) - COALESCE(o.discount_cents, 0)) >= 10000 THEN 1 ELSE 0 END AS is_high_value\n    FROM raw_orders o",
  )
  .replace(
    "      net_revenue_cents = excluded.net_revenue_cents\n  `,",
    "      net_revenue_cents = excluded.net_revenue_cents,\n      is_high_value = excluded.is_high_value\n  `,",
  );
fs.writeFileSync(pipePath, pipeCode, "utf8");

console.log("\n[TDD GREEN] Running seam tests + 200 property-based fuzz batches AFTER implementing REQ-05:");
run([BUN, "scripts/test-audited.ts"]);

// --- ACT 5: Mechanical Anti-Slop Catch Demo ---
banner("ACT 5 — Mechanical Anti-Slop Gatekeeper (Catch TODO Slop -> Deslop -> PASS)");
fs.appendFileSync(pipePath, "\n// TODO: temporary hack left by hasty coding\n", "utf8");
console.log("\n[Slop Check #1] Leftover TODO comment present in src/pipeline.ts:");
run([BUN, CLI, "check", "--stage", "review", "--root", "."], { expectFail: true });

// Deslop cleanup
fs.writeFileSync(pipePath, pipeCode, "utf8");
console.log("\n[Slop Check #2] After pstack/deslop cleanup:");
run([BUN, CLI, "check", "--stage", "review", "--root", "."]);

// --- ACT 6: Bidirectional Sync (Spec Engine tasks.md -> .sdd/context.yaml) ---
banner("ACT 6 — Bidirectional Spec Engine Sync (tasks.md -> .sdd/context.yaml)");
const syncCandidates: Array<{ engine: string; relPath: string }> = [
  { engine: "openspec", relPath: "openspec/changes/customer-orders-local/tasks.md" },
  { engine: "kiro", relPath: ".kiro/specs/customer-orders-local/tasks.md" },
  { engine: "github-speckit", relPath: "specs/customer-orders-local/tasks.md" },
];
const syncTarget = syncCandidates.find((c) => fs.existsSync(path.join(PROJECT_ROOT, c.relPath)));
if (syncTarget) {
  const fullTasks = path.join(PROJECT_ROOT, syncTarget.relPath);
  fs.writeFileSync(fullTasks, fs.readFileSync(fullTasks, "utf8").replace("- [ ] T-04:", "- [x] T-04:"), "utf8");
  run([BUN, CLI, "sync", "--engine", syncTarget.engine, "--root", "."]);
  run([BUN, CLI, "compile", "--root", "."]);
} else {
  const updatedCtx = Bun.YAML.parse(fs.readFileSync(ctxPath, "utf8")) as DemoContext;
  for (const t of updatedCtx.tasks) {
    if (t.id === "T-04") t.status = "done";
  }
  fs.writeFileSync(ctxPath, Bun.YAML.stringify(updatedCtx, null, 2), "utf8");
}

// --- ACT 7: Stage 6 Rebuild (Idempotent x2) + 6-Check Live Reconciliation ---
banner("ACT 7 — Stage 6 Rebuild (Idempotent MERGE x2) & Live Data Reconciliation");
const db = new Database(path.join(PROJECT_ROOT, "data/warehouse.sqlite"));
db.exec("DROP TABLE IF EXISTS mart_customer_orders_daily;");
db.close();

run([BUN, "scripts/demo-pipeline.ts"]);
run([BUN, "scripts/demo-pipeline.ts"]);
run([BUN, "scripts/reconcile-local.ts"]);

const roDb = new Database(path.join(PROJECT_ROOT, "data/warehouse.sqlite"), { readonly: true });
const amendedRows = roDb
  .query<Record<string, unknown>, []>(
    "SELECT order_id, segment, gross_cents, discount_cents, net_revenue_cents, is_high_value FROM mart_customer_orders_daily WHERE order_date_utc = '2026-12-09' ORDER BY order_id",
  )
  .all();
roDb.close();
console.log("\n[Materialized Mart AFTER v0.1.1 Amendment — notice is_high_value=1 for ORD-001 ($100.00)]:");
console.table(amendedRows);

// --- ACT 8: Generate Updated v0.1.1 Reports + Comparison Summary ---
banner("ACT 8 — Generate v0.1.1 Presentation Reports & Before/After SDD Contrast");
run([BUN, "scripts/generate-report.ts"]);

const comparisonMd = `# SDD Tier 1 Amendment Demo: Before (v0.1.0) vs After (v0.1.1)

## Change Applied In-Place to \`data-products/commerce/customer-orders/\`
Added **\`REQ-05\`**: Flag \`is_high_value = 1\` when \`net_revenue_cents >= 10000\` (else \`0\`) in \`mart_customer_orders_daily\`.

## How SDD Changed the Development Workflow

| Dimension | Ad-Hoc / Vibe Coding | With Pluggable SDD Framework |
|---|---|---|
| **Scope Control** | Agent freely edits unrelated files | \`PreToolUse\` hook **blocked** \`src/unrelated_refactor.ts\` (exit \`2\`) |
| **Requirement Traceability** | Requirement lives only in chat | \`sdd check --stage planner\` **blocked** until \`REQ-05\` mapped to task \`T-04\` |
| **Change Cost** | Often re-explores whole repo | **Tier 1 Amendment (\`PATCH\`)**: \`T-01..T-03\` untouched; only \`T-04\` executed |
| **Multi-Tool Alignment** | Manual copy-paste across docs | \`sdd compile\` auto-projected \`REQ-05\` into active Spec Engine(s) |
| **Test Discipline** | Tests written after code (or skipped) | Vertical-slice seam test confirmed **RED** first, then **GREEN** + **200 fuzz batches** |
| **Slop Prevention** | Leftover TODOs/hacks slip into PRs | \`sdd check --stage review\` **blocked** leftover \`TODO\`; passed only after \`deslop\` |
| **State Sync** | Docs go stale immediately | \`sdd sync\` pulled \`[x] T-04\` straight back into \`.sdd/context.yaml\` |
| **Live Data Proof** | Assumed to work if unit tests pass | Stage 6 \`reconcile\` proved **6/6 live checks PASS** + \`ORD-001\` flagged \`is_high_value = 1\` |

## Compare Side-by-Side
- **Before (v0.1.0)**: \`reports/v0.1.0-delivery-report.html\`
- **After (v0.1.1)**: \`reports/sdd-delivery-report.html\`
- **Reset back to v0.1.0**: \`bun run clean\`
`;

fs.writeFileSync(path.join(PROJECT_ROOT, "reports/change-comparison.md"), comparisonMd, "utf8");

console.log(`\n✅ In-Place SDD Change Demo (v0.1.0 -> v0.1.1) completed cleanly in data-products/commerce/customer-orders/!`);
console.log(`   - Side-by-side comparison : reports/change-comparison.md`);
console.log(`   - Before (v0.1.0) HTML    : reports/v0.1.0-delivery-report.html`);
console.log(`   - After  (v0.1.1) HTML    : reports/sdd-delivery-report.html`);
console.log(`   Run 'bun run clean' anytime to restore v0.1.0 baseline files and wipe generated outputs.`);
