#!/usr/bin/env bun
/**
 * Resets data-products/commerce/customer-orders/ back to its pristine v0.1.0 pre-demo state:
 *   1. Removes all generated runtime data, reports, scan results, audit logs,
 *      compiled Runtime / Spec Engine artifacts, and any extra files created by live agents.
 *   2. Restores all canonical v0.1.0 baseline files from .demo-baseline/*.baseline.
 */
import fs from "node:fs";
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const BASELINE_DIR = path.join(PROJECT_ROOT, ".demo-baseline");

const GENERATED_TARGETS = [
  // Local SQLite warehouse & runtime outputs
  "data",
  "docs",
  "reports",
  "models",
  "src",
  "tests",
  "contracts",
  "odps.yaml",
  ".sdd/specs",
  ".sdd/adr",
  ".sdd/initiatives",
  ".sdd/prs",
  ".sdd/graph",
  ".codegraph",
  "graphify-out",
  ".sdd/tickets",
  ".sdd/scan-results",
  ".sdd/audit",
  ".sdd/.compile-manifest.json",
  ".git",
  // Compiled Runtime Adapter outputs (Claude Code & Codex)
  ".mcp.json",
  "CLAUDE.md",
  ".claude",
  ".claude-plugin",
  "AGENTS.md",
  ".agents",
  ".codex",
  ".codex-plugin",
  // Compiled Spec Engine outputs (OpenSpec, GitHub Spec Kit, Kiro) & Factory Runner exports
  "openspec",
  ".specify",
  "specs",
  ".kiro",
  ".kestra",
  "WORKFLOW.md",
];

const removed: string[] = [];
for (const rel of GENERATED_TARGETS) {
  const full = path.join(PROJECT_ROOT, rel);
  if (fs.existsSync(full)) {
    fs.rmSync(full, { recursive: true, force: true });
    removed.push(rel);
  }
}

const BASELINE_RESTORES: Array<{ baseline: string; target: string }> = [
  { baseline: "config.yaml.baseline", target: ".sdd/config.yaml" },
  { baseline: "context.yaml.baseline", target: ".sdd/context.yaml" },
  { baseline: "spec.md.baseline", target: ".sdd/specs/customer-orders-local/spec.md" },
  { baseline: "design.md.baseline", target: ".sdd/specs/customer-orders-local/design.md" },
  { baseline: "tasks.md.baseline", target: ".sdd/specs/customer-orders-local/tasks.md" },
  { baseline: "0001-partition-replace-over-row-merge.md.baseline", target: ".sdd/adr/0001-partition-replace-over-row-merge.md" },
  { baseline: "odps.yaml.baseline", target: "odps.yaml" },
  { baseline: "customer-orders-daily.odcs.yaml.baseline", target: "contracts/odcs/customer-orders-daily.odcs.yaml" },
  { baseline: "pipeline.ts.baseline", target: "src/pipeline.ts" },
  { baseline: "pipeline.test.ts.baseline", target: "tests/pipeline.test.ts" },
  { baseline: "invariants.property.test.ts.baseline", target: "tests/invariants.property.test.ts" },
];

const restored: string[] = [];
for (const entry of BASELINE_RESTORES) {
  const src = path.join(BASELINE_DIR, entry.baseline);
  const dst = path.join(PROJECT_ROOT, entry.target);
  if (!fs.existsSync(src)) continue;
  const srcText = fs.readFileSync(src, "utf8");
  const dstText = fs.existsSync(dst) ? fs.readFileSync(dst, "utf8") : "";
  if (srcText !== dstText) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, srcText, "utf8");
    restored.push(entry.target);
  }
}

if (restored.length > 0) {
  console.log(`Restored ${restored.length} baseline v0.1.0 file(s): ${restored.join(", ")}`);
}
if (removed.length === 0 && restored.length === 0) {
  console.log("Already clean: at v0.1.0 baseline with no generated demo artifacts.");
} else if (removed.length > 0) {
  console.log(`Cleaned ${removed.length} generated/mutable path(s): ${removed.join(", ")}`);
}
