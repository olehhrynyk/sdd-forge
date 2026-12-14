#!/usr/bin/env bun
/**
 * Local zero-MCP implementation of /sdd-scan (Data Engineering Pack Prep).
 * Opens data/warehouse.sqlite in READ-ONLY mode, inspects schemas, row counts,
 * null rates, and PII column name heuristics — NEVER writes raw PII values.
 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const DB_PATH = path.join(PROJECT_ROOT, "data/warehouse.sqlite");
const OUT_PATH = path.join(PROJECT_ROOT, ".sdd/scan-results/local-warehouse.yaml");
const AUDIT_PATH = path.join(PROJECT_ROOT, ".sdd/audit/customer-orders-local.tsv");

const PII_PATTERNS = [/email/i, /phone/i, /ssn/i, /address/i, /dob/i, /card/i];

function appendAuditFallback(verdict: string, evidence: string): void {
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  fs.mkdirSync(path.dirname(AUDIT_PATH), { recursive: true });
  const row = [new Date().toISOString(), "scan", "local-script", "sdd-scan", flat(verdict), flat(evidence)].join("\t");
  fs.appendFileSync(AUDIT_PATH, `${row}\n`, "utf8");
}

async function executeAudited<T extends { verdict: string; evidence: string }>(fn: () => T): Promise<T> {
  const auditModPath = path.join(PROJECT_ROOT, "src/audit-log.ts");
  if (fs.existsSync(auditModPath)) {
    const mod = await import(auditModPath);
    if (typeof mod.runAudited === "function") {
      return mod.runAudited("scan", fn);
    }
  }
  try {
    const outcome = fn();
    appendAuditFallback(outcome.verdict, outcome.evidence);
    return outcome;
  } catch (err) {
    appendAuditFallback("FAIL", `error: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

const { scanReport, piiFound } = await executeAudited(() => {
  if (!fs.existsSync(DB_PATH)) {
    throw new Error("Local warehouse not found. Run `bun run seed` first.");
  }

  const db = new Database(DB_PATH, { readonly: true });
  try {
    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'raw_%' ORDER BY name",
      )
      .all();

    const scanReport = {
      scanned_at: new Date().toISOString(),
      source: "data/warehouse.sqlite (local read-only sqlite, no MCP)",
      raw_pii_values_captured: false,
      tables: tables.map(({ name }) => {
        const rowCount = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM "${name}"`).get()?.n ?? 0;
        const cols = db.query<{ name: string; type: string; notnull: number }, []>(`PRAGMA table_info("${name}")`).all();
        const columns = cols.map((c) => {
          const nulls =
            db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM "${name}" WHERE "${c.name}" IS NULL`).get()?.n ?? 0;
          const piiCandidate = PII_PATTERNS.some((re) => re.test(c.name));
          return {
            name: c.name,
            type: c.type,
            null_rate: rowCount > 0 ? Number((nulls / rowCount).toFixed(3)) : 0,
            pii_candidate: piiCandidate,
          };
        });
        return {
          name,
          row_count: rowCount,
          pii_candidates: columns.filter((c) => c.pii_candidate).map((c) => c.name),
          columns,
        };
      }),
    };

    fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
    fs.writeFileSync(OUT_PATH, Bun.YAML.stringify(scanReport, null, 2), "utf8");

    const piiFound = scanReport.tables.flatMap((t) => t.pii_candidates);
    return {
      scanReport,
      piiFound,
      verdict: "PASS",
      evidence: `tables=${scanReport.tables.length}, pii_candidates=[${piiFound.join(",")}]`,
    };
  } finally {
    db.close();
  }
});

console.log(`Scanned ${scanReport.tables.length} raw tables -> ${path.relative(PROJECT_ROOT, OUT_PATH)}`);
console.log(`Detected PII candidates (metadata only, zero raw values saved): ${piiFound.join(", ") || "none"}`);
