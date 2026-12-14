import fs from "node:fs";
import path from "node:path";

export type AuditKind = "scan" | "test" | "reconciliation";

const KINDS: readonly AuditKind[] = ["scan", "test", "reconciliation"];
const DEFAULT_AUDIT_PATH = path.resolve(import.meta.dir, "../.sdd/audit/customer-orders-local.tsv");

const SENSITIVE_KEY_VALUE = /\b(customer_email|customer_phone|email|phone|salt|secret|password|token|api_key)\b(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi;
const EMAIL = /[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+/g;
const PHONE = /\+\d[\d\s().-]{6,}\d|\(\d{3}\)\s*\d{3}[-.\s]?\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g;

function redact(s: string): string {
  return s
    .replace(SENSITIVE_KEY_VALUE, "$1$2[REDACTED]")
    .replace(EMAIL, "[REDACTED_EMAIL]")
    .replace(PHONE, "[REDACTED_PHONE]");
}

export function appendAuditRow(kind: AuditKind, verdict: string, evidence: string, file: string = DEFAULT_AUDIT_PATH): void {
  if (!KINDS.includes(kind)) {
    throw new Error(`Unknown audit kind: ${kind}`);
  }
  const flat = (s: string) => redact(s).replace(/\s+/g, " ").trim();
  const row = [new Date().toISOString(), kind, "factory:implementer", `sdd-${kind}`, flat(verdict), flat(evidence)].join("\t");
  fs.appendFileSync(file, `${row}\n`);
}

export interface AuditOutcome {
  verdict: string;
  evidence: string;
}

export function runAudited<T extends AuditOutcome>(kind: AuditKind, run: () => T, file: string = DEFAULT_AUDIT_PATH): T {
  let outcome: T;
  try {
    outcome = run();
  } catch (err) {
    appendAuditRow(kind, "FAIL", `error: ${err instanceof Error ? err.message : String(err)}`, file);
    throw err;
  }
  appendAuditRow(kind, outcome.verdict, outcome.evidence, file);
  return outcome;
}
