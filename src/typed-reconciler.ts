import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fillPlaceholders, judge, readQualityRules, type OdcsQualityRule } from "./odcs-quality.ts";
import { isValidCalendarDate, isValidIsoTimestamp, validateProjectSchemas, type ProjectSchemaValidationReport } from "./typed-validator.ts";

export type OdcsLogicalType = "string" | "number" | "integer" | "boolean" | "date" | "timestamp" | "object" | "array";

export interface OdcsPropertySpec {
  name: string;
  /** The column name in the database, when it differs from `name`. */
  physicalName?: string;
  /** Absent when the contract does not say; then the type is not checked. */
  logicalType?: OdcsLogicalType;
  physicalType?: string;
  primaryKey?: boolean;
  primaryKeyPosition?: number;
  required?: boolean;
  unique?: boolean;
  classification?: string;
  logicalTypeOptions?: {
    minimum?: number;
    maximum?: number;
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    enum?: unknown[];
  };
}

export interface OdcsTableSpec {
  name: string;
  physicalName: string;
  properties: OdcsPropertySpec[];
}

export interface ParsedOdcsContract {
  filePath: string;
  id: string;
  name: string;
  version: string;
  status: string;
  servers: Array<{ server: string; type: string; location?: string; path?: string }>;
  tables: OdcsTableSpec[];
  quality: OdcsQualityRule[];
  /** The contract has `quality` at the top level, where the standard does not allow it. */
  hasTopLevelQuality: boolean;
}

export interface NumericColumnProfile {
  column: string;
  count: number;
  nullCount: number;
  sum: number;
  min: number | null;
  max: number | null;
}

export interface TableReconciliationResult {
  table: string;
  ok: boolean;
  rowCount: number;
  contentSha256: string;
  schemaErrors: string[];
  typeViolations: string[];
  uniquenessErrors: string[];
  piiLeaks: string[];
  warnings: string[];
  numericProfiles: NumericColumnProfile[];
}

export interface QualityCheckResult {
  ruleType: string;
  label: string;
  severity: "error" | "warning" | "info";
  ok: boolean;
  observed: number | null;
  expected: string;
  detail?: string;
}

export interface SourceToTargetMetricDiff {
  sourceCol: string;
  targetCol: string;
  sourceSum: number;
  targetSum: number;
  delta: number;
  tolerance: number;
  ok: boolean;
}

export interface SourceToTargetReconciliationResult {
  ok: boolean;
  sourceTable: string;
  targetTable: string;
  keyColumn: string;
  sourceRows: number;
  targetRows: number;
  missingInTarget: number;
  extraInTarget: number;
  metricDiffs: SourceToTargetMetricDiff[];
  errors: string[];
}

export interface TypedContractReconciliationReport {
  ok: boolean;
  contractId: string;
  contractPath: string;
  databasePath: string;
  executedAt: string;
  tables: TableReconciliationResult[];
  qualityChecks: QualityCheckResult[];
  /** Quality rules this check could not run, each with the reason. */
  notEvaluated: string[];
  errors: string[];
  warnings: string[];
  auditReportPath?: string;
}

export interface FullProjectReconciliationSummary {
  ok: boolean;
  projectRoot: string;
  schemaValidation?: ProjectSchemaValidationReport;
  contracts: TypedContractReconciliationReport[];
}

const RAW_PII_COL_RE = /(?:^|_)(email|e_mail|phone|mobile|ssn|social_security|password|passwd|passport|credit_card|iban|dob|date_of_birth|street_address)(?:$|_)/i;
const EMAIL_VALUE_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const PHONE_VALUE_RE = /(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/;
const WRITE_SQL_RE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|REPLACE|VACUUM|REINDEX)\b/i;

function quoteIdent(ident: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ident)) {
    throw new Error(`Unsafe SQL identifier rejected: '${ident}'`);
  }
  return `"${ident}"`;
}

function isCompatibleSqliteType(logicalType: OdcsLogicalType | undefined, declaredRaw: string): boolean {
  const decl = declaredRaw.trim().toUpperCase();
  if (!decl) return true; // SQLite allows untyped expressions in views
  switch (logicalType) {
    case "integer":
      return /INT/.test(decl);
    case "number":
      return /(REAL|FLOA|DOUB|NUM|DEC|INT)/.test(decl);
    case "string":
    case "date":
    case "timestamp":
      return /(TEXT|CHAR|CLOB|VARCHAR|DATE|TIME)/.test(decl);
    case "boolean":
      return /(BOOL|INT)/.test(decl);
    case "object":
    case "array":
      return /(TEXT|JSON|BLOB)/.test(decl);
    default:
      return true;
  }
}

/** The value of a contract property in a row, whether the row uses physical or contract names. */
function cell(row: Record<string, unknown>, prop: OdcsPropertySpec): unknown {
  return row[prop.physicalName && prop.physicalName in row ? prop.physicalName : prop.name];
}

function validateCellValue(value: unknown, prop: OdcsPropertySpec): string | null {
  if (value === null || value === undefined) {
    if (prop.required || prop.primaryKey) {
      return `NULL value in required column '${prop.name}'`;
    }
    return null;
  }

  switch (prop.logicalType) {
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        return `expected integer for '${prop.name}', got ${typeof value} (${JSON.stringify(value)})`;
      }
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return `expected finite number for '${prop.name}', got ${typeof value} (${JSON.stringify(value)})`;
      }
      break;
    case "string":
      if (typeof value !== "string") {
        return `expected string for '${prop.name}', got ${typeof value}`;
      }
      if (prop.primaryKey && value.trim().length === 0) {
        return `empty string in primary key column '${prop.name}'`;
      }
      break;
    case "boolean":
      if (typeof value !== "boolean" && value !== 0 && value !== 1) {
        return `expected boolean (or 0/1) for '${prop.name}', got ${JSON.stringify(value)}`;
      }
      break;
    case "date":
      if (typeof value !== "string" || !isValidCalendarDate(value)) {
        return `invalid ISO calendar date for '${prop.name}': ${JSON.stringify(value)} (expected YYYY-MM-DD)`;
      }
      break;
    case "timestamp":
      if (typeof value !== "string" || (!isValidIsoTimestamp(value) && !isValidCalendarDate(value))) {
        return `invalid ISO timestamp for '${prop.name}': ${JSON.stringify(value)}`;
      }
      break;
    case "object":
      if (typeof value === "string") {
        try {
          const parsed = JSON.parse(value);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return `expected JSON object for '${prop.name}'`;
          }
        } catch {
          return `invalid JSON object string for '${prop.name}'`;
        }
      } else if (typeof value !== "object" || Array.isArray(value)) {
        return `expected object for '${prop.name}', got ${typeof value}`;
      }
      break;
    case "array":
      if (typeof value === "string") {
        try {
          const parsed = JSON.parse(value);
          if (!Array.isArray(parsed)) return `expected JSON array for '${prop.name}'`;
        } catch {
          return `invalid JSON array string for '${prop.name}'`;
        }
      } else if (!Array.isArray(value)) {
        return `expected array for '${prop.name}', got ${typeof value}`;
      }
      break;
  }

  const opts = prop.logicalTypeOptions;
  if (opts) {
    if (typeof value === "number") {
      if (typeof opts.minimum === "number" && value < opts.minimum) {
        return `value ${value} < minimum ${opts.minimum} for '${prop.name}'`;
      }
      if (typeof opts.maximum === "number" && value > opts.maximum) {
        return `value ${value} > maximum ${opts.maximum} for '${prop.name}'`;
      }
    }
    if (typeof value === "string") {
      if (typeof opts.minLength === "number" && value.length < opts.minLength) {
        return `length ${value.length} < minLength ${opts.minLength} for '${prop.name}'`;
      }
      if (typeof opts.maxLength === "number" && value.length > opts.maxLength) {
        return `length ${value.length} > maxLength ${opts.maxLength} for '${prop.name}'`;
      }
      if (typeof opts.pattern === "string" && !new RegExp(opts.pattern).test(value)) {
        return `value ${JSON.stringify(value)} does not match /${opts.pattern}/ for '${prop.name}'`;
      }
    }
    if (Array.isArray(opts.enum) && !opts.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
      return `value ${JSON.stringify(value)} not in enum [${opts.enum.map((e) => JSON.stringify(e)).join(", ")}] for '${prop.name}'`;
    }
  }

  return null;
}

/** ODCS 3.2 lists allowed values in `enum` on the property; older contracts of ours use `logicalTypeOptions.enum`. */
function readTypeOptions(property: Record<string, unknown>): OdcsPropertySpec["logicalTypeOptions"] {
  const options = property.logicalTypeOptions as OdcsPropertySpec["logicalTypeOptions"];
  if (!Array.isArray(property.enum)) return options && typeof options === "object" ? options : undefined;
  return { ...options, enum: property.enum.map((e) => (e && typeof e === "object" ? (e as { value: unknown }).value : e)) };
}

/**
 * Parses an ODCS v3.x YAML contract into a strongly-typed runtime structure.
 */
export function parseOdcsContract(filePath: string): ParsedOdcsContract {
  const full = path.resolve(filePath);
  const raw = fs.readFileSync(full, "utf8");
  const doc = Bun.YAML.parse(raw) as Record<string, unknown>;
  if (!doc || doc.kind !== "DataContract") {
    throw new Error(`File is not a valid ODCS DataContract: ${filePath}`);
  }

  const servers = Array.isArray(doc.servers)
    ? (doc.servers as Array<Record<string, unknown>>).map((s) => ({
        server: String(s.server ?? ""),
        type: String(s.type ?? "").toLowerCase(),
        location: typeof s.location === "string" ? s.location : undefined,
        path: typeof s.path === "string" ? s.path : undefined,
      }))
    : [];

  const tables: OdcsTableSpec[] = Array.isArray(doc.schema)
    ? (doc.schema as Array<Record<string, unknown>>).map((t) => ({
        name: String(t.name ?? t.physicalName ?? ""),
        physicalName: String(t.physicalName ?? t.name ?? ""),
        properties: Array.isArray(t.properties)
          ? (t.properties as Array<Record<string, unknown>>).map((p) => ({
              name: String(p.name ?? ""),
              physicalName: typeof p.physicalName === "string" ? p.physicalName : undefined,
              logicalType: typeof p.logicalType === "string" ? (p.logicalType as OdcsLogicalType) : undefined,
              physicalType: typeof p.physicalType === "string" ? p.physicalType : undefined,
              primaryKey: Boolean(p.primaryKey),
              primaryKeyPosition: typeof p.primaryKeyPosition === "number" ? p.primaryKeyPosition : undefined,
              required: Boolean(p.required),
              unique: Boolean(p.unique),
              classification: typeof p.classification === "string" ? p.classification : undefined,
              logicalTypeOptions: readTypeOptions(p),
            }))
          : [],
      }))
    : [];

  const { rules, hasTopLevelRules } = readQualityRules(doc);

  return {
    filePath: full,
    id: String(doc.id ?? path.basename(full, ".yaml")),
    name: String(doc.name ?? ""),
    version: String(doc.version ?? "0.0.0"),
    status: String(doc.status ?? "draft"),
    servers,
    tables,
    quality: rules,
    hasTopLevelQuality: hasTopLevelRules,
  };
}

/**
 * Strongly-typed validation of in-memory or JSON/JSONL records directly against an ODCS table schema.
 */
export function validateRecordsAgainstOdcsTable(
  records: Array<Record<string, unknown>>,
  tableSpec: OdcsTableSpec,
  opts?: { maxErrors?: number },
): TableReconciliationResult {
  const maxErrors = opts?.maxErrors ?? 25;
  const schemaErrors: string[] = [];
  const typeViolations: string[] = [];
  const uniquenessErrors: string[] = [];
  const piiLeaks: string[] = [];
  const warnings: string[] = [];

  const declaredNames = new Set(tableSpec.properties.flatMap((p) => [p.name, p.physicalName ?? p.name]));
  const pkCols = tableSpec.properties
    .filter((p) => p.primaryKey)
    .sort((a, b) => (a.primaryKeyPosition ?? 99) - (b.primaryKeyPosition ?? 99));
  const uniqueCols = tableSpec.properties.filter((p) => p.unique && !p.primaryKey);

  const seenPk = new Set<string>();
  const seenUnique = new Map<string, Set<string>>(uniqueCols.map((u) => [u.name, new Set()]));
  const numStats = new Map<string, { count: number; nullCount: number; sum: number; min: number | null; max: number | null }>();
  for (const p of tableSpec.properties) {
    if (p.logicalType === "integer" || p.logicalType === "number") {
      numStats.set(p.name, { count: 0, nullCount: 0, sum: 0, min: null, max: null });
    }
  }

  const hasher = crypto.createHash("sha256");

  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    // Flag undeclared PII keys
    for (const k of Object.keys(row)) {
      if (!declaredNames.has(k) && RAW_PII_COL_RE.test(k) && !k.toLowerCase().endsWith("_hash")) {
        if (schemaErrors.length < maxErrors) {
          schemaErrors.push(`Row ${i}: undeclared raw PII column '${k}' present in record`);
        }
      }
    }

    const canonicalCells: unknown[] = [];
    for (const prop of tableSpec.properties) {
      const val = cell(row, prop);
      canonicalCells.push(val ?? null);

      const err = validateCellValue(val, prop);
      if (err && typeViolations.length < maxErrors) {
        typeViolations.push(`Row ${i}: ${err}`);
      }

      if (prop.logicalType === "integer" || prop.logicalType === "number") {
        const st = numStats.get(prop.name)!;
        if (val === null || val === undefined) {
          st.nullCount++;
        } else if (typeof val === "number" && Number.isFinite(val)) {
          st.count++;
          st.sum += val;
          st.min = st.min === null ? val : Math.min(st.min, val);
          st.max = st.max === null ? val : Math.max(st.max, val);
        }
      }

      // Raw PII value scan on non-restricted string columns
      if (
        typeof val === "string" &&
        prop.classification !== "restricted" &&
        !prop.name.toLowerCase().endsWith("_hash")
      ) {
        if (EMAIL_VALUE_RE.test(val) && piiLeaks.length < maxErrors) {
          piiLeaks.push(`Row ${i} column '${prop.name}': raw email pattern detected in non-restricted output`);
        } else if (PHONE_VALUE_RE.test(val) && piiLeaks.length < maxErrors) {
          piiLeaks.push(`Row ${i} column '${prop.name}': raw phone pattern detected in non-restricted output`);
        }
      }
    }

    if (pkCols.length > 0) {
      const pkKey = JSON.stringify(pkCols.map((c) => cell(row, c) ?? null));
      if (seenPk.has(pkKey) && uniquenessErrors.length < maxErrors) {
        uniquenessErrors.push(`Duplicate primary key (${pkCols.map((c) => c.name).join(",")}) at row ${i}`);
      }
      seenPk.add(pkKey);
    }

    for (const u of uniqueCols) {
      const v = cell(row, u);
      if (v === null || v === undefined) continue;
      const set = seenUnique.get(u.name)!;
      const key = JSON.stringify(v);
      if (set.has(key) && uniquenessErrors.length < maxErrors) {
        uniquenessErrors.push(`Duplicate unique value in column '${u.name}' at row ${i}`);
      }
      set.add(key);
    }

    hasher.update(JSON.stringify(canonicalCells));
    hasher.update("\n");
  }

  const numericProfiles: NumericColumnProfile[] = [...numStats.entries()].map(([column, st]) => ({
    column,
    count: st.count,
    nullCount: st.nullCount,
    sum: Math.round(st.sum * 1e6) / 1e6,
    min: st.min,
    max: st.max,
  }));

  return {
    table: tableSpec.physicalName,
    ok: schemaErrors.length === 0 && typeViolations.length === 0 && uniquenessErrors.length === 0 && piiLeaks.length === 0,
    rowCount: records.length,
    contentSha256: hasher.digest("hex").slice(0, 16),
    schemaErrors,
    typeViolations,
    uniquenessErrors,
    piiLeaks,
    warnings,
    numericProfiles,
  };
}

/**
 * Strongly-typed Source-to-Target SQLite reconciliation (row counts, key parity, and metric conservation).
 */
export function reconcileSourceToTarget(
  dbPath: string,
  spec: {
    sourceTable: string;
    targetTable: string;
    keyColumn: string;
    metricColumns?: Array<{ sourceCol: string; targetCol?: string; tolerance?: number }>;
  },
): SourceToTargetReconciliationResult {
  const db = new Database(dbPath, { readonly: true });
  try {
    const src = quoteIdent(spec.sourceTable);
    const tgt = quoteIdent(spec.targetTable);
    const key = quoteIdent(spec.keyColumn);

    const sourceRows = Number((db.query(`SELECT COUNT(*) AS c FROM ${src}`).get() as { c: number }).c);
    const targetRows = Number((db.query(`SELECT COUNT(*) AS c FROM ${tgt}`).get() as { c: number }).c);

    const missingInTarget = Number(
      (
        db
          .query(`SELECT COUNT(*) AS c FROM ${src} s LEFT JOIN ${tgt} t ON s.${key} = t.${key} WHERE t.${key} IS NULL`)
          .get() as { c: number }
      ).c,
    );
    const extraInTarget = Number(
      (
        db
          .query(`SELECT COUNT(*) AS c FROM ${tgt} t LEFT JOIN ${src} s ON t.${key} = s.${key} WHERE s.${key} IS NULL`)
          .get() as { c: number }
      ).c,
    );

    const errors: string[] = [];
    if (sourceRows !== targetRows) {
      errors.push(`Row count mismatch: ${spec.sourceTable}=${sourceRows} vs ${spec.targetTable}=${targetRows}`);
    }
    if (missingInTarget > 0) {
      errors.push(`${missingInTarget} key(s) in '${spec.sourceTable}.${spec.keyColumn}' missing from '${spec.targetTable}'`);
    }
    if (extraInTarget > 0) {
      errors.push(`${extraInTarget} extra key(s) in '${spec.targetTable}.${spec.keyColumn}' not present in '${spec.sourceTable}'`);
    }

    const metricDiffs: SourceToTargetMetricDiff[] = [];
    for (const mc of spec.metricColumns ?? []) {
      const sCol = quoteIdent(mc.sourceCol);
      const tColName = mc.targetCol ?? mc.sourceCol;
      const tCol = quoteIdent(tColName);
      const tol = mc.tolerance ?? 0;
      const sourceSum = Number((db.query(`SELECT COALESCE(SUM(${sCol}), 0) AS s FROM ${src}`).get() as { s: number }).s);
      const targetSum = Number((db.query(`SELECT COALESCE(SUM(${tCol}), 0) AS s FROM ${tgt}`).get() as { s: number }).s);
      const delta = Math.round(Math.abs(targetSum - sourceSum) * 1e6) / 1e6;
      const ok = delta <= tol;
      metricDiffs.push({
        sourceCol: mc.sourceCol,
        targetCol: tColName,
        sourceSum,
        targetSum,
        delta,
        tolerance: tol,
        ok,
      });
      if (!ok) {
        errors.push(
          `Metric conservation failed for '${mc.sourceCol}'->'${tColName}': source=${sourceSum}, target=${targetSum}, delta=${delta} > tolerance=${tol}`,
        );
      }
    }

    return {
      ok: errors.length === 0,
      sourceTable: spec.sourceTable,
      targetTable: spec.targetTable,
      keyColumn: spec.keyColumn,
      sourceRows,
      targetRows,
      missingInTarget,
      extraInTarget,
      metricDiffs,
      errors,
    };
  } finally {
    db.close();
  }
}

type Row = Record<string, unknown>;

/** The number a library metric counts, or undefined for a metric this check does not know. */
function countMetric(db: Database, rule: OdcsQualityRule, tables: Set<string>): { count: number; detail?: string } | undefined {
  const table = quoteIdent(rule.scope.table!);
  const count = (sql: string) => Number(Object.values(db.query(sql).get() as Row)[0]);
  const columnName = (name: unknown) => quoteIdent(rule.scope.columns.get(String(name)) ?? String(name));
  const args = rule.arguments;

  if (rule.metric === "rowCount") return { count: count(`SELECT COUNT(*) FROM ${table}`) };
  // Not in the standard: compares the row count with another table in the same database.
  if (rule.metric === "rowCountMatch" && typeof args.source === "string" && tables.has(args.source)) {
    const target = count(`SELECT COUNT(*) FROM ${table}`);
    const source = count(`SELECT COUNT(*) FROM ${quoteIdent(args.source)}`);
    return { count: Math.abs(target - source), detail: `target=${target}, source=${source}` };
  }
  if (rule.metric === "duplicateValues" && Array.isArray(args.properties)) {
    const columns = args.properties.map(columnName).join(", ");
    return {
      count: count(`SELECT (SELECT COUNT(*) FROM ${table}) - (SELECT COUNT(*) FROM (SELECT DISTINCT ${columns} FROM ${table}))`),
    };
  }
  if (!rule.scope.column) return undefined;

  const column = quoteIdent(rule.scope.column);
  if (rule.metric === "nullValues") return { count: count(`SELECT COUNT(*) FROM ${table} WHERE ${column} IS NULL`) };
  if (rule.metric === "duplicateValues") return { count: count(`SELECT COUNT(${column}) - COUNT(DISTINCT ${column}) FROM ${table}`) };

  const countWhere = (counts: (value: unknown) => boolean) =>
    (db.query(`SELECT ${column} AS v, COUNT(*) AS n FROM ${table} GROUP BY ${column}`).all() as Array<{ v: unknown; n: number }>)
      .filter((g) => counts(g.v))
      .reduce((sum, g) => sum + g.n, 0);
  if (rule.metric === "missingValues") {
    const missing = new Set((Array.isArray(args.missingValues) ? args.missingValues : [null, ""]).map(String));
    return { count: countWhere((v) => missing.has(String(v))) };
  }
  if (rule.metric === "invalidValues") {
    const valid = Array.isArray(args.validValues) ? new Set(args.validValues.map(String)) : undefined;
    const pattern = typeof args.pattern === "string" ? new RegExp(args.pattern) : undefined;
    if (!valid && !pattern) return undefined;
    return {
      count: countWhere((v) => v !== null && ((valid && !valid.has(String(v))) || (pattern && !pattern.test(String(v))) || false)),
    };
  }
  return undefined;
}

function evaluateQualityRule(
  db: Database,
  rule: OdcsQualityRule,
  existingTables: Set<string>,
): QualityCheckResult | { notEvaluated: string } {
  const skip = (reason: string) => ({ notEvaluated: `Quality rule '${rule.label}' was not evaluated: ${reason}` });
  const base = { label: rule.label, severity: rule.severity };
  const ruleType = rule.type === "library" ? `library:${rule.metric}` : rule.type;

  if (rule.type === "text") return skip("it is a text rule for people");
  if (rule.type === "custom") return skip(`it is for another tool (${rule.engine ?? "no engine named"})`);
  if (rule.bounds.length === 0) return skip("it has no operator such as mustBe");

  if (rule.type === "library") {
    if (!rule.metric) return skip("it names no metric");
    if (!rule.scope.table || !existingTables.has(rule.scope.table)) {
      return { ...base, ruleType, ok: false, observed: null, expected: "target table present", detail: "The table of this rule is not in the database." };
    }
    const counted = countMetric(db, rule, existingTables);
    if (!counted) return skip(`metric '${rule.metric}' is not supported here, or its arguments are missing`);
    const total = rule.percent ? Number((db.query(`SELECT COUNT(*) AS n FROM ${quoteIdent(rule.scope.table)}`).get() as { n: number }).n) : 0;
    const observed = rule.percent ? (total === 0 ? 0 : (counted.count * 100) / total) : counted.count;
    return { ...base, ruleType, observed, ...judge(observed, rule), ...(counted.detail ? { detail: counted.detail } : {}) };
  }

  if (!rule.query) return skip("it has no query");
  let sql: string;
  try {
    sql = fillPlaceholders(rule.query, rule.scope, quoteIdent);
  } catch (err) {
    return skip(err instanceof Error ? err.message : String(err));
  }
  if (!/^(SELECT|WITH)\b/i.test(sql) || WRITE_SQL_RE.test(sql)) {
    return {
      ...base,
      ruleType,
      severity: "error",
      ok: false,
      observed: null,
      expected: "read-only SELECT",
      detail: `Blocked non-readonly ODCS SQL quality query: ${sql.slice(0, 100)}`,
    };
  }
  try {
    const row = db.query(sql).get() as Row | null;
    const value = row ? Object.values(row)[0] : null;
    const observed = value === null || value === "" || Number.isNaN(Number(value)) ? null : Number(value);
    return {
      ...base,
      ruleType,
      observed,
      ...judge(observed, rule),
      ...(observed === null ? { detail: "The query returned no number." } : {}),
    };
  } catch (err) {
    return { ...base, ruleType, ok: false, observed: null, expected: "valid SQL", detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Contract-Driven Strongly Typed Reconciliation:
 * Validates live SQLite tables, physical/logical types, PK/unique constraints, row-level types,
 * zero-PII leaks, and executable ODCS `quality[]` assertions directly against an ODCS v3.x contract.
 */
export function reconcileOdcsContractAgainstSqlite(
  projectRoot: string,
  contractPath: string,
  opts?: { dbPath?: string; writeAudit?: boolean; maxErrorsPerTable?: number },
): TypedContractReconciliationReport {
  const resolvedRoot = path.resolve(projectRoot);
  const contract = parseOdcsContract(contractPath);
  // ODCS has no server type for SQLite, so a valid contract says `custom` (or `local`) and gives the file.
  const sqliteServer =
    contract.servers.find((s) => s.type === "sqlite") ??
    contract.servers.find((s) => /\.(sqlite3?|db)$/i.test(s.path ?? s.location ?? ""));
  const serverRel = sqliteServer?.location ?? sqliteServer?.path;
  const dbPath = opts?.dbPath
    ? path.resolve(resolvedRoot, opts.dbPath)
    : serverRel
      ? path.resolve(resolvedRoot, serverRel)
      : "";

  const errors: string[] = [];
  const warnings: string[] = [];
  const tableResults: TableReconciliationResult[] = [];
  const qualityChecks: QualityCheckResult[] = [];
  const notEvaluated: string[] = [];

  if (!dbPath || !fs.existsSync(dbPath)) {
    errors.push(
      `SQLite database for contract '${contract.id}' not found at '${dbPath || "(undeclared in servers[])"}'`,
    );
    return {
      ok: false,
      contractId: contract.id,
      contractPath: path.relative(resolvedRoot, contract.filePath).replaceAll(path.sep, "/"),
      databasePath: dbPath ? path.relative(resolvedRoot, dbPath).replaceAll(path.sep, "/") : "(missing)",
      executedAt: new Date().toISOString(),
      tables: [],
      qualityChecks: [],
      notEvaluated,
      errors,
      warnings,
    };
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    const existingTables = new Set(
      (db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );

    // 1 & 2. Per-table schema, physical-to-logical types, row-level typed validation, PKs, PII, & content SHA
    for (const tableSpec of contract.tables) {
      const tName = tableSpec.physicalName;
      if (!existingTables.has(tName)) {
        const msg = `Contract table '${tName}' missing from SQLite database`;
        errors.push(msg);
        tableResults.push({
          table: tName,
          ok: false,
          rowCount: 0,
          contentSha256: "",
          schemaErrors: [msg],
          typeViolations: [],
          uniquenessErrors: [],
          piiLeaks: [],
          warnings: [],
          numericProfiles: [],
        });
        continue;
      }

      const pragmaRows = db.query(`PRAGMA table_info(${quoteIdent(tName)})`).all() as Array<{
        name: string;
        type: string;
        notnull: number;
        pk: number;
      }>;
      const liveCols = new Map(pragmaRows.map((c) => [c.name, c]));
      const schemaErrors: string[] = [];
      const tableWarnings: string[] = [];

      for (const prop of tableSpec.properties) {
        const live = liveCols.get(prop.physicalName ?? prop.name);
        if (!live) {
          schemaErrors.push(`Missing declared column '${tName}.${prop.name}' (expected ${prop.logicalType})`);
          continue;
        }
        if (!isCompatibleSqliteType(prop.logicalType, live.type)) {
          schemaErrors.push(
            `Type mismatch on '${tName}.${prop.name}': ODCS logicalType='${prop.logicalType}' incompatible with SQLite type '${live.type}'`,
          );
        }
        if (prop.primaryKey && live.pk === 0) {
          schemaErrors.push(`Primary key not enforced on '${tName}.${prop.name}' (PRAGMA pk=0)`);
        }
        if (prop.required && !prop.primaryKey && live.notnull === 0) {
          tableWarnings.push(`Column '${tName}.${prop.name}' is required in ODCS but lacks SQLite NOT NULL constraint (still checked row-by-row)`);
        }
      }

      // Check for undocumented extra columns (block immediately if raw PII!)
      const declaredCols = new Set(tableSpec.properties.map((p) => p.physicalName ?? p.name));
      for (const liveName of liveCols.keys()) {
        if (!declaredCols.has(liveName)) {
          if (RAW_PII_COL_RE.test(liveName) && !liveName.toLowerCase().endsWith("_hash")) {
            schemaErrors.push(`Undocumented raw PII column '${tName}.${liveName}' violates ODCS contract`);
          } else {
            tableWarnings.push(`Undocumented extra column '${tName}.${liveName}' not declared in ODCS contract`);
          }
        }
      }

      // Deterministic ordered row scan for row-level typed validation + content digest
      const pkOrderCols = tableSpec.properties
        .filter((p) => p.primaryKey && liveCols.has(p.physicalName ?? p.name))
        .sort((a, b) => (a.primaryKeyPosition ?? 99) - (b.primaryKeyPosition ?? 99))
        .map((p) => quoteIdent(p.physicalName ?? p.name));
      const orderClause = pkOrderCols.length > 0 ? ` ORDER BY ${pkOrderCols.join(", ")}` : "";
      const liveRows = db.query(`SELECT * FROM ${quoteIdent(tName)}${orderClause}`).all() as Array<Record<string, unknown>>;

      const rowRes = validateRecordsAgainstOdcsTable(liveRows, tableSpec, {
        maxErrors: opts?.maxErrorsPerTable ?? 25,
      });
      rowRes.schemaErrors.unshift(...schemaErrors);
      rowRes.warnings.push(...tableWarnings);
      rowRes.ok =
        rowRes.schemaErrors.length === 0 &&
        rowRes.typeViolations.length === 0 &&
        rowRes.uniquenessErrors.length === 0 &&
        rowRes.piiLeaks.length === 0;

      tableResults.push(rowRes);
      if (!rowRes.ok) {
        errors.push(...rowRes.schemaErrors, ...rowRes.typeViolations, ...rowRes.uniquenessErrors, ...rowRes.piiLeaks);
      }
      warnings.push(...rowRes.warnings);
    }

    // 3. Quality rules: each one is run or listed as not evaluated
    if (contract.hasTopLevelQuality) {
      warnings.push("Quality rules are at the top level of the contract. ODCS allows them only under schema[] or its properties.");
    }
    for (const rule of contract.quality) {
      const check = evaluateQualityRule(db, rule, existingTables);
      if ("notEvaluated" in check) {
        notEvaluated.push(check.notEvaluated);
        continue;
      }
      qualityChecks.push(check);
      if (!check.ok && check.severity === "error") {
        errors.push(
          `ODCS quality rule '${check.label}' failed: ${check.detail ?? `observed=${check.observed}, expected ${check.expected}`}`,
        );
      }
    }
  } finally {
    db.close();
  }

  const report: TypedContractReconciliationReport = {
    ok: errors.length === 0,
    contractId: contract.id,
    contractPath: path.relative(resolvedRoot, contract.filePath).replaceAll(path.sep, "/"),
    databasePath: path.relative(resolvedRoot, dbPath).replaceAll(path.sep, "/"),
    executedAt: new Date().toISOString(),
    tables: tableResults,
    qualityChecks,
    notEvaluated,
    errors,
    warnings,
  };

  if (opts?.writeAudit !== false) {
    const safeId = contract.id.replace(/[^A-Za-z0-9_-]+/g, "-");
    const relAudit = `.sdd/audit/typed-reconcile-${safeId}.json`;
    const fullAudit = path.join(resolvedRoot, relAudit);
    fs.mkdirSync(path.dirname(fullAudit), { recursive: true });
    fs.writeFileSync(fullAudit, JSON.stringify(report, null, 2) + "\n", "utf8");
    report.auditReportPath = relAudit;
  }

  return report;
}

/**
 * Discovers all ODCS contracts under `contracts/odcs/*.odcs.yaml` for a Data Product,
 * runs optional `.sdd/*.yaml` strict JSON Schema validation, and executes contract-driven
 * strongly-typed reconciliation against live SQLite outputs.
 */
export function runProjectTypedReconciliation(
  projectRoot: string,
  opts?: {
    contractPath?: string;
    dbPath?: string;
    includeSchemas?: boolean;
    writeAudit?: boolean;
    initiativeId?: string;
  },
): FullProjectReconciliationSummary {
  const resolvedRoot = path.resolve(projectRoot);
  const schemaValidation = opts?.includeSchemas
    ? validateProjectSchemas(resolvedRoot, { initiativeId: opts.initiativeId })
    : undefined;

  let contractFiles: string[] = [];
  if (opts?.contractPath) {
    contractFiles = [path.resolve(resolvedRoot, opts.contractPath)];
  } else {
    const odcsDir = path.join(resolvedRoot, "contracts/odcs");
    if (fs.existsSync(odcsDir)) {
      contractFiles = fs
        .readdirSync(odcsDir)
        .filter((f) => f.endsWith(".odcs.yaml") || f.endsWith(".odcs.yml"))
        .sort()
        .map((f) => path.join(odcsDir, f));
    }
  }

  const contracts: TypedContractReconciliationReport[] = contractFiles.map((c) =>
    reconcileOdcsContractAgainstSqlite(resolvedRoot, c, {
      dbPath: opts?.dbPath,
      writeAudit: opts?.writeAudit,
    }),
  );

  const ok = (schemaValidation ? schemaValidation.ok : true) && contracts.every((c) => c.ok);
  return {
    ok,
    projectRoot: resolvedRoot,
    schemaValidation,
    contracts,
  };
}
