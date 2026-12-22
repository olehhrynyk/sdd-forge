#!/usr/bin/env bun
/**
 * Validates a data contract in two layers:
 *   1. the official ODCS schema of its version (src/data-product/)
 *   2. SDD rules: what the standard leaves open, but our checks and gates rely on
 */
import fs from "node:fs";
import path from "node:path";
import { checkDataProducts, type Finding } from "../../../../src/data-product/check.ts";
import { parseYaml } from "../../../../src/data-product/yaml.ts";

export interface OdcsColumnSummary {
  table: string;
  name: string;
  logicalType: string;
  classification?: string;
  primaryKey: boolean;
  required: boolean;
}

export interface OdcsValidationResult {
  ok: boolean;
  filePath: string;
  id?: string;
  apiVersion?: string;
  version?: string;
  servers: string[];
  tables: string[];
  columns: OdcsColumnSummary[];
  errors: string[];
  warnings: string[];
}

const STATUSES = ["proposed", "draft", "active", "deprecated", "retired"];
const CLASSIFICATIONS = ["public", "internal", "confidential", "restricted"];

type Obj = Record<string, unknown>;
const objects = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x) => typeof x === "object" && x !== null) : []);
const text = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : String(v));

export function describeFinding(f: Finding): string {
  return `${f.file}:${f.line}${f.path ? ` ${f.path}` : ""}: ${f.message}`;
}

/** Words that mark a file as unfinished. */
export function findMarkers(raw: string): string[] {
  return /\b(?:TODO|FIXME)\b/.test(raw) ? ["SDD rule: a TODO/FIXME marker is left in the file."] : [];
}

function sddRules(doc: Obj): string[] {
  const errors: string[] = [];
  if (!STATUSES.includes(text(doc.status) ?? "")) errors.push(`SDD rule: 'status' must be one of ${STATUSES.join(", ")}.`);
  const tables = objects(doc.schema);
  if (tables.length === 0) errors.push("SDD rule: the contract must describe at least one table in 'schema'.");
  for (const table of tables) {
    const columns = objects(table.properties);
    if (columns.length === 0) errors.push(`SDD rule: '${table.name}' must list its columns in 'properties'.`);
    const seen = new Set<string>();
    for (const column of columns) {
      const name = `${table.name}.${column.name}`;
      if (seen.has(name)) errors.push(`SDD rule: column '${name}' is there twice.`);
      seen.add(name);
      if (!column.logicalType) errors.push(`SDD rule: '${name}' needs a 'logicalType'. Without it, its values are not checked.`);
      if (column.primaryKey === true && column.required !== true) errors.push(`SDD rule: primary key column '${name}' must have 'required: true'.`);
      if (column.classification !== undefined && !CLASSIFICATIONS.includes(String(column.classification))) {
        errors.push(`SDD rule: classification '${column.classification}' of '${name}' must be one of ${CLASSIFICATIONS.join(", ")}.`);
      }
    }
  }
  for (const sla of objects(doc.slaProperties)) {
    if (!/\d/.test(String(sla.value))) errors.push(`SDD rule: slaProperties '${sla.property}' needs a value that can be measured, not '${sla.value}'.`);
    if (typeof sla.value === "number" && !sla.unit) errors.push(`SDD rule: slaProperties '${sla.property}' needs a 'unit'.`);
  }
  return errors;
}

/** Messages name the file relative to `cwd`, by default the folder it is in. */
export function validateOdcsFile(filePath: string, cwd = path.dirname(path.resolve(filePath))): OdcsValidationResult {
  const result: OdcsValidationResult = { ok: false, filePath, servers: [], tables: [], columns: [], errors: [], warnings: [] };
  if (!fs.existsSync(filePath)) {
    result.errors.push(`ODCS file not found: ${filePath}`);
    return result;
  }
  const check = checkDataProducts({ paths: [path.resolve(filePath)], cwd });
  for (const f of check.findings) (f.level === "error" ? result.errors : result.warnings).push(describeFinding(f));
  if (check.findings.some((f) => f.rule === "yaml")) return result;

  const raw = fs.readFileSync(filePath, "utf8");
  const doc = (parseYaml(raw).value ?? {}) as Obj;
  if (check.files[0]?.standard !== "odcs") {
    if (result.errors.length === 0) result.errors.push(`${path.basename(filePath)} is not a data contract. It needs 'kind: DataContract'.`);
    return result;
  }
  result.errors.push(...findMarkers(raw), ...sddRules(doc));

  const tables = objects(doc.schema);
  return {
    ...result,
    ok: result.errors.length === 0,
    id: text(doc.id),
    apiVersion: text(doc.apiVersion),
    version: text(doc.version),
    servers: objects(doc.servers).map((s) => String(s.server)),
    tables: tables.map((t) => String(t.name)),
    columns: tables.flatMap((t) =>
      objects(t.properties).map((c) => ({
        table: String(t.name),
        name: String(c.name),
        logicalType: text(c.logicalType) ?? "",
        classification: text(c.classification),
        primaryKey: c.primaryKey === true,
        required: c.required === true,
      })),
    ),
  };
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
