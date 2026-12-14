import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCustomerOrdersDaily } from "../src/build-customer-orders-daily";
import { appendAuditRow, runAudited, type AuditKind } from "../src/audit-log";

const SLA_MS = 300_000;

function auditFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-")), "audit.tsv");
}

function referenceDb(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE raw_customers (customer_id TEXT NOT NULL, customer_email TEXT, customer_phone TEXT, segment TEXT, updated_at TEXT NOT NULL)");
  db.run("CREATE TABLE raw_orders (order_id TEXT, order_date_utc TEXT NOT NULL, customer_id TEXT, gross_cents INTEGER, discount_cents INTEGER)");
  db.transaction(() => {
    for (let c = 0; c < 1000; c++) {
      db.run("INSERT INTO raw_customers VALUES (?,?,?,?,?)", [`c${c}`, `email-token-${c}`, "phone-token", "gold", "2026-12-10T00:00:00Z"]);
      for (let o = 0; o < 20; o++) {
        db.run("INSERT INTO raw_orders VALUES (?,?,?,?,?)", [`o${c}-${o}`, `2026-12-0${1 + (o % 8)}`, `c${c}`, 1000 + o, o % 3 === 0 ? null : 10]);
      }
    }
  })();
  return db;
}

describe("Run Partition SLA", () => {
  test("every Run Partition on the reference dataset completes within 300s", () => {
    const db = referenceDb();
    const partitions = Array.from({ length: 8 }, (_, i) => `2026-12-0${1 + i}`);
    for (const date of partitions) {
      const start = performance.now();
      buildCustomerOrdersDaily(db, { from: date, to: date }, "salt");
      expect(performance.now() - start).toBeLessThanOrEqual(SLA_MS);
      expect(db.query("SELECT COUNT(*) AS n FROM mart_customer_orders_daily WHERE order_date_utc = ?").get(date)).not.toEqual({ n: 0 });
    }
  });
});

describe("appendAuditRow", () => {
  test.each<AuditKind>(["scan", "test", "reconciliation"])("appends exactly one %s row and preserves prior rows", (kind) => {
    const file = auditFile();
    const prior = "timestamp\tstage\tactor\tcommand\tverdict\tdetail\n2026-01-01T00:00:00.000Z\tx\ty\tz\tPASS\told\n";
    fs.writeFileSync(file, prior);

    appendAuditRow(kind, "PASS", "evidence for run", file);

    const after = fs.readFileSync(file, "utf8");
    expect(after.startsWith(prior)).toBe(true);
    const added = after.slice(prior.length).split("\n").filter(Boolean);
    expect(added).toHaveLength(1);
    const cols = added[0]!.split("\t");
    expect(cols).toHaveLength(6);
    expect(cols[1]).toBe(kind);
    expect(cols[4]).toBe("PASS");
    expect(cols[5]).toBe("evidence for run");
    expect(Number.isNaN(Date.parse(cols[0]!))).toBe(false);
  });

  test("one row per kind accumulates across calls and keeps rows single-line", () => {
    const file = auditFile();
    appendAuditRow("scan", "PASS", "a", file);
    appendAuditRow("test", "FAIL", "multi\nline\ttext", file);
    appendAuditRow("reconciliation", "PASS", "c", file);
    const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
    expect(lines.map((l) => l.split("\t")[1])).toEqual(["scan", "test", "reconciliation"]);
    expect(lines.every((l) => l.split("\t").length === 6)).toBe(true);
  });

  test("redacts raw PII and salt from verdict and evidence before writing", () => {
    const file = auditFile();
    const jane = ["tok-a", "example.invalid"].join("@");
    const bob = ["tok-b", "example.invalid"].join("@");
    const phoneA = ["+0", " (000) ", "000", "-", "0000"].join("");
    const phoneB = ["000", "000", "0000"].join("-");
    appendAuditRow(
      "test",
      "FAIL salt=s3cr3t-salt",
      `customer_email=${jane} customer_phone: ${phoneA} mail ${bob} call ${phoneB} salt: "hunter2" rows=20000 date=2026-12-01`,
      file,
    );
    const written = fs.readFileSync(file, "utf8");
    for (const leaked of [jane, bob, phoneA, phoneB, "s3cr3t-salt", "hunter2"]) {
      expect(written).not.toContain(leaked);
    }
    expect(written).toContain("rows=20000");
    expect(written).toContain("2026-12-01");
    expect(written.trimEnd().split("\t")).toHaveLength(6);
  });

  test("rejects an unknown kind without writing", () => {
    const file = auditFile();
    expect(() => appendAuditRow("deploy" as AuditKind, "PASS", "x", file)).toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("runAudited", () => {
  test("appends the outcome row on success", () => {
    const file = auditFile();
    const out = runAudited("scan", () => ({ verdict: "PASS", evidence: "tables=2" }), file);
    expect(out.verdict).toBe("PASS");
    const cols = fs.readFileSync(file, "utf8").trimEnd().split("\t");
    expect(cols[1]).toBe("scan");
    expect(cols[4]).toBe("PASS");
  });

  test.each(["scan", "reconciliation", "test"] as const)("appends a FAIL row and rethrows when a %s run throws", (kind) => {
    const file = auditFile();
    expect(() =>
      runAudited(kind, () => {
        throw new Error("Local warehouse not found");
      }, file),
    ).toThrow("Local warehouse not found");
    const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    const cols = lines[0]!.split("\t");
    expect(cols[1]).toBe(kind);
    expect(cols[4]).toBe("FAIL");
    expect(cols[5]).toContain("Local warehouse not found");
  });
});
