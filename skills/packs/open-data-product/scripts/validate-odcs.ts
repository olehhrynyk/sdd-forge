#!/usr/bin/env bun
/**
 * Deterministic Open Data Contract Standard (ODCS v3.x) Validator (zero external deps).
 * Validates:
 *   1. apiVersion (v3.x), kind: DataContract, id, version, status
 *   2. servers[] declarations (server + type)
 *   3. schema[] tables and properties[] (logicalType, primaryKey/required, classification)
 *   4. quality[] assertions and numeric slaProperties[]
 *   5. Zero hardcoded secrets or TODO/FIXME markers
 */
import fs from "node:fs";
import path from "node:path";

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
  dataProduct?: string;
  servers: string[];
  tables: string[];
  columns: OdcsColumnSummary[];
  errors: string[];
  warnings: string[];
}

const API_VERSION_RE = /^v3\.\d+\.\d+$/;
const VALID_STATUS = new Set(["proposed", "draft", "active", "deprecated", "retired"]);
const VALID_LOGICAL_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "date",
  "timestamp",
  "object",
  "array",
]);
const VALID_CLASSIFICATIONS = new Set(["public", "internal", "confidential", "restricted"]);
const VALID_QUALITY_TYPES = new Set(["library", "sql", "text", "custom"]);
const SECRET_PATTERNS = [/\bsk-[A-Za-z0-9]{20,}\b/, /\bghp_[A-Za-z0-9]{20,}\b/, /\bAKIA[0-9A-Z]{16}\b/];

export function validateOdcsFile(filePath: string): OdcsValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const servers: string[] = [];
  const tables: string[] = [];
  const columns: OdcsColumnSummary[] = [];

  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      filePath,
      servers,
      tables,
      columns,
      errors: [`ODCS file not found: ${filePath}`],
      warnings,
    };
  }

  const raw = fs.readFileSync(filePath, "utf8");
  for (const re of SECRET_PATTERNS) {
    if (re.test(raw)) errors.push("Hardcoded credential/secret detected in ODCS contract.");
  }
  if (/\b(?:TODO|FIXME)\b/.test(raw)) {
    errors.push("Leftover TODO/FIXME marker detected in ODCS contract.");
  }

  let doc: any;
  try {
    doc = Bun.YAML.parse(raw);
  } catch (err) {
    return {
      ok: false,
      filePath,
      servers,
      tables,
      columns,
      errors: [`Invalid ODCS YAML: ${err instanceof Error ? err.message : String(err)}`],
      warnings,
    };
  }

  if (!doc?.apiVersion || !API_VERSION_RE.test(String(doc.apiVersion))) {
    errors.push(`ODCS 'apiVersion' must match v3.x.y (got '${doc?.apiVersion ?? ""}').`);
  }
  if (doc?.kind !== "DataContract") {
    errors.push(`ODCS 'kind' must be 'DataContract' (got '${doc?.kind ?? ""}').`);
  }
  if (!doc?.id || typeof doc.id !== "string") errors.push("Missing ODCS root 'id'.");
  if (!doc?.version || typeof doc.version !== "string") errors.push("Missing ODCS root 'version'.");
  if (!VALID_STATUS.has(String(doc?.status ?? ""))) {
    errors.push("ODCS 'status' must be proposed | draft | active | deprecated | retired.");
  }

  // Servers
  if (Array.isArray(doc?.servers)) {
    for (const s of doc.servers) {
      if (!s?.server || !s?.type) {
        errors.push("Every ODCS 'servers[]' entry must declare 'server' and 'type'.");
      } else {
        servers.push(String(s.server));
      }
    }
  } else {
    warnings.push("ODCS contract defines no 'servers[]' output endpoints.");
  }

  // Schema tables & column properties
  if (!Array.isArray(doc?.schema) || doc.schema.length === 0) {
    errors.push("ODCS contract must define a non-empty 'schema[]' array of objects/tables.");
  } else {
    for (const obj of doc.schema) {
      if (!obj?.name) {
        errors.push("ODCS schema object missing 'name'.");
        continue;
      }
      tables.push(String(obj.name));
      if (obj.logicalType !== "object") {
        errors.push(`ODCS schema.${obj.name}.logicalType must be 'object' (got '${obj.logicalType ?? ""}').`);
      }
      if (!Array.isArray(obj.properties) || obj.properties.length === 0) {
        errors.push(`ODCS schema.${obj.name} must declare a non-empty 'properties[]' column array.`);
        continue;
      }
      const seenCols = new Set<string>();
      for (const prop of obj.properties) {
        if (!prop?.name) {
          errors.push(`ODCS schema.${obj.name} property missing 'name'.`);
          continue;
        }
        if (seenCols.has(prop.name)) {
          errors.push(`Duplicate column '${prop.name}' in ODCS schema.${obj.name}.`);
        }
        seenCols.add(prop.name);

        if (!VALID_LOGICAL_TYPES.has(String(prop.logicalType ?? ""))) {
          errors.push(
            `ODCS schema.${obj.name}.${prop.name} has invalid logicalType '${prop.logicalType ?? ""}' (expected string|number|integer|boolean|date|timestamp|object|array).`,
          );
        }
        if (prop.classification && !VALID_CLASSIFICATIONS.has(String(prop.classification))) {
          errors.push(
            `ODCS schema.${obj.name}.${prop.name} has invalid classification '${prop.classification}' (expected public|internal|confidential|restricted).`,
          );
        }
        if (prop.primaryKey === true && prop.required !== true) {
          errors.push(`ODCS primary key column '${obj.name}.${prop.name}' must set 'required: true'.`);
        }
        columns.push({
          table: String(obj.name),
          name: String(prop.name),
          logicalType: String(prop.logicalType ?? ""),
          classification: prop.classification ? String(prop.classification) : undefined,
          primaryKey: Boolean(prop.primaryKey),
          required: Boolean(prop.required),
        });
      }
    }
  }

  // Quality assertions (contract-level and schema-level)
  const allQuality: any[] = [
    ...(Array.isArray(doc?.quality) ? doc.quality : []),
    ...(Array.isArray(doc?.schema)
      ? doc.schema.flatMap((s: any) => (Array.isArray(s?.quality) ? s.quality : []))
      : []),
  ];
  for (const q of allQuality) {
    if (!VALID_QUALITY_TYPES.has(String(q?.type ?? ""))) {
      errors.push(`ODCS quality rule has invalid type '${q?.type ?? ""}' (expected library|sql|text|custom).`);
    }
    if (!q?.dimension) {
      errors.push("ODCS quality rule missing 'dimension' (e.g., completeness, uniqueness, validity, accuracy).");
    }
  }

  // SLA properties
  if (Array.isArray(doc?.slaProperties)) {
    for (const sla of doc.slaProperties) {
      if (!sla?.property) errors.push("ODCS slaProperties entry missing 'property'.");
      if (typeof sla?.value !== "number") {
        errors.push(`ODCS slaProperties.${sla?.property ?? "?"} must declare a numeric 'value'.`);
      }
      if (!sla?.unit) {
        errors.push(`ODCS slaProperties.${sla?.property ?? "?"} must declare an explicit 'unit'.`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    filePath,
    id: doc?.id ? String(doc.id) : undefined,
    apiVersion: doc?.apiVersion ? String(doc.apiVersion) : undefined,
    version: doc?.version ? String(doc.version) : undefined,
    dataProduct: doc?.dataProduct ? String(doc.dataProduct) : undefined,
    servers,
    tables,
    columns,
    errors,
    warnings,
  };
}

if (import.meta.main) {
  const target = process.argv[2] ?? "skills/packs/open-data-product/templates/odcs-3.1.template.yaml";
  const resolved = path.resolve(process.cwd(), target);
  const res = validateOdcsFile(resolved);
  if (res.warnings.length > 0) {
    console.warn("Warnings:");
    for (const w of res.warnings) console.warn(`  - ${w}`);
  }
  if (!res.ok) {
    console.error(`FAIL: ODCS v3 validation failed for ${target} (${res.errors.length} error(s)):`);
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(
    `PASS: Valid ODCS ${res.apiVersion} contract '${res.id}' (tables=[${res.tables.join(", ")}], columns=${res.columns.length}, servers=[${res.servers.join(", ")}]).`,
  );
}
