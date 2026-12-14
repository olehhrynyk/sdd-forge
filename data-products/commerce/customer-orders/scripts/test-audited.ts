#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const AUDIT_PATH = path.join(PROJECT_ROOT, ".sdd/audit/customer-orders-local.tsv");

const proc = Bun.spawn([process.execPath, "test", ...process.argv.slice(2)], {
  stdout: "inherit",
  stderr: "pipe",
});
const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
process.stderr.write(stderr);

const summary = stderr
  .split("\n")
  .filter((l) => /^\s*\d+ (pass|fail)\b/.test(l))
  .map((l) => l.trim())
  .join(", ");
const verdict = code === 0 ? "PASS" : "FAIL";
const evidence = `bun test exit ${code}: ${summary}`;

const auditModPath = path.join(PROJECT_ROOT, "src/audit-log.ts");
if (fs.existsSync(auditModPath)) {
  const mod = await import(auditModPath);
  if (typeof mod.appendAuditRow === "function") {
    mod.appendAuditRow("test", verdict, evidence);
  }
} else {
  fs.mkdirSync(path.dirname(AUDIT_PATH), { recursive: true });
  const row = [new Date().toISOString(), "test", "local-script", "sdd-test", verdict, evidence.replace(/\s+/g, " ").trim()].join("\t");
  fs.appendFileSync(AUDIT_PATH, `${row}\n`, "utf8");
}

process.exit(code);
