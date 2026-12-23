#!/usr/bin/env bun
/**
 * Validates a data contract in three layers:
 *   1. the official ODCS schema of its version (src/data-product/)
 *   2. SDD rules: what the standard leaves open, but our checks and gates rely on (../policy.yaml)
 *   3. the company's data-product-policy.yaml, when the repository has one
 */
import fs from "node:fs";
import path from "node:path";
import { checkDataProducts, isContract, type CheckOptions, type CheckResult, type Finding } from "../../../../src/data-product/check.ts";
import { asText, entriesOf, readTables, type Obj } from "../../../../src/data-product/contract.ts";
import { applyPolicies, findPolicyFile, loadPolicies, PolicyError } from "../../../../src/data-product/policy.ts";

export interface OdcsColumnSummary {
  table: string;
  name: string;
  logicalType: string;
  classification?: string;
  primaryKey: boolean;
  required: boolean;
}

export interface OdcsContractSummary {
  filePath: string;
  id?: string;
  apiVersion?: string;
  version?: string;
  servers: string[];
  tables: string[];
  columns: OdcsColumnSummary[];
}

export interface OdcsValidationResult extends OdcsContractSummary {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

const SDD_RULES = path.resolve(import.meta.dir, "../policy.yaml");

/** The official schemas, the links and all rules. Messages name files relative to `cwd`. */
export function checkWithRules(options: CheckOptions & { cwd: string }): { check: CheckResult; errors: string[]; warnings: string[] } {
  const check = checkDataProducts(options);
  const findings = [...check.findings];
  const errors: string[] = [];
  const company = findPolicyFile(options.cwd);
  // One by one, so a mistake in the company's file does not switch our own rules off.
  for (const file of [SDD_RULES, ...(company ? [company] : [])]) {
    try {
      findings.push(...applyPolicies(loadPolicies([file], options.cwd), check.documents).findings);
    } catch (err) {
      if (!(err instanceof PolicyError)) throw err;
      errors.push(`The policy cannot be used: ${err.message}`);
    }
  }
  const describe = (f: Finding) => {
    const layer = f.rule === "todo" || f.rule.startsWith("policy/sdd-") ? "SDD rule: " : f.rule.startsWith("policy/") ? `Company rule ${f.rule.slice("policy/".length)}: ` : "";
    return `${layer}${f.file}:${f.line}${f.path ? ` ${f.path}` : ""}: ${f.message}${f.advice ? ` ${f.advice}` : ""}`;
  };
  // A file that is marked as unfinished does not pass a gate.
  const isError = (f: Finding) => f.level === "error" || f.rule === "todo";
  return { check, errors: [...errors, ...findings.filter(isError).map(describe)], warnings: findings.filter((f) => !isError(f)).map(describe) };
}

export function summariseContract(filePath: string, doc: Obj): OdcsContractSummary {
  const tables = readTables(doc);
  return {
    filePath,
    id: asText(doc.id),
    apiVersion: asText(doc.apiVersion),
    version: asText(doc.version),
    servers: entriesOf(doc.servers).map(({ raw }) => String(raw.server)),
    tables: tables.map((t) => t.name),
    columns: tables.flatMap((t) =>
      t.columns.map(({ name, raw }) => ({
        table: t.name,
        name,
        logicalType: asText(raw.logicalType) ?? "",
        classification: asText(raw.classification),
        primaryKey: raw.primaryKey === true,
        required: raw.required === true,
      })),
    ),
  };
}

export function validateOdcsFile(filePath: string): OdcsValidationResult {
  const nothing = { ok: false, ...summariseContract(filePath, {}), errors: [] as string[], warnings: [] as string[] };
  if (!fs.existsSync(filePath)) return { ...nothing, errors: [`ODCS file not found: ${filePath}`] };
  const { check, errors, warnings } = checkWithRules({ paths: [path.resolve(filePath)], cwd: path.dirname(path.resolve(filePath)) });
  const contract = check.documents.find(isContract);
  if (!contract) {
    return { ...nothing, warnings, errors: errors.length > 0 ? errors : [`${path.basename(filePath)} is not a data contract. It needs 'kind: DataContract'.`] };
  }
  return { ok: errors.length === 0, ...summariseContract(filePath, contract.doc), errors, warnings };
}

if (import.meta.main) {
  const target = process.argv[2] ?? "skills/packs/open-data-product/templates/contract.odcs.yaml";
  const res = validateOdcsFile(path.resolve(process.cwd(), target));
  for (const w of res.warnings) console.warn(`WARN: ${w}`);
  if (!res.ok) {
    console.error(`FAIL: ${target} is not a valid data contract (${res.errors.length} error(s)):`);
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`PASS: Valid ODCS ${res.apiVersion} contract '${res.id}' (tables=[${res.tables.join(", ")}], columns=${res.columns.length}, servers=[${res.servers.join(", ")}]).`);
}
