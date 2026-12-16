import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isValidCalendarDate, isValidIsoTimestamp, validateProjectSchemas, type ProjectSchemaValidationReport } from "./typed-validator.ts";

export type OdcsLogicalType = "string" | "number" | "integer" | "boolean" | "date" | "timestamp" | "object" | "array";

export interface OdcsPropertySpec {
  name: string;
  logicalType: OdcsLogicalType;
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

export interface OdcsQualityRule {
  type: "library" | "sql" | "text" | "custom";
  dimension?: string;
  metric?: string;
  description?: string;
  query?: string;
  severity?: "error" | "warning" | "info";
  mustBe?: number;
  mustBeNot?: number;
  mustBeGreaterThan?: number;
  mustBeGreaterThanOrEqualTo?: number;
  mustBeLessThan?: number;
  mustBeLessThanOrEqualTo?: number;
  mustBeBetween?: [number, number];
  arguments?: Record<string, unknown>;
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

function isCompatibleSqliteType(logicalType: OdcsLogicalType, declaredRaw: string): boolean {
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

function evaluateNumericAssertion(observed: number, rule: OdcsQualityRule): { ok: boolean; expected: string } {
  if (typeof rule.mustBe === "number") {
    return { ok: observed === rule.mustBe, expected: `== ${rule.mustBe}` };
  }
  if (typeof rule.mustBeNot === "number") {
    return { ok: observed !== rule.mustBeNot, expected: `!= ${rule.mustBeNot}` };
  }
  if (typeof rule.mustBeGreaterThan === "number") {
    return { ok: observed > rule.mustBeGreaterThan, expected: `> ${rule.mustBeGreaterThan}` };
  }
  if (typeof rule.mustBeGreaterThanOrEqualTo === "number") {
    return { ok: observed >= rule.mustBeGreaterThanOrEqualTo, expected: `>= ${rule.mustBeGreaterThanOrEqualTo}` };
  }
  if (typeof rule.mustBeLessThan === "number") {
    return { ok: observed < rule.mustBeLessThan, expected: `< ${rule.mustBeLessThan}` };
  }
  if (typeof rule.mustBeLessThanOrEqualTo === "number") {
    return { ok: observed <= rule.mustBeLessThanOrEqualTo, expected: `<= ${rule.mustBeLessThanOrEqualTo}` };
  }
  if (Array.isArray(rule.mustBeBetween) && rule.mustBeBetween.length === 2) {
    const [lo, hi] = rule.mustBeBetween;
    return { ok: observed >= lo && observed <= hi, expected: `between [${lo}, ${hi}]` };
  }
  return { ok: observed === 0, expected: "== 0 (default)" };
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
              logicalType: String(p.logicalType ?? "string") as OdcsLogicalType,
              physicalType: typeof p.physicalType === "string" ? p.physicalType : undefined,
              primaryKey: Boolean(p.primaryKey),
              primaryKeyPosition: typeof p.primaryKeyPosition === "number" ? p.primaryKeyPosition : undefined,
              required: Boolean(p.required),
              unique: Boolean(p.unique),
              classification: typeof p.classification === "string" ? p.classification : undefined,
              logicalTypeOptions:
                p.logicalTypeOptions && typeof p.logicalTypeOptions === "object"
                  ? (p.logicalTypeOptions as OdcsPropertySpec["logicalTypeOptions"])
                  : undefined,
            }))
          : [],
      }))
    : [];

  const quality: OdcsQualityRule[] = Array.isArray(doc.quality)
    ? (doc.quality as Array<Record<string, unknown>>).map((q) => ({
        type: String(q.type ?? "custom") as OdcsQualityRule["type"],
        dimension: typeof q.dimension === "string" ? q.dimension : undefined,
        metric: typeof q.metric === "string" ? q.metric : undefined,
        description: typeof q.description === "string" ? q.description : undefined,
        query: typeof q.query === "string" ? q.query : undefined,
        severity: (q.severity as OdcsQualityRule["severity"]) ?? "error",
        mustBe: typeof q.mustBe === "number" ? q.mustBe : undefined,
        mustBeNot: typeof q.mustBeNot === "number" ? q.mustBeNot : undefined,
        mustBeGreaterThan: typeof q.mustBeGreaterThan === "number" ? q.mustBeGreaterThan : undefined,
        mustBeGreaterThanOrEqualTo:
          typeof q.mustBeGreaterThanOrEqualTo === "number" ? q.mustBeGreaterThanOrEqualTo : undefined,
        mustBeLessThan: typeof q.mustBeLessThan === "number" ? q.mustBeLessThan : undefined,
        mustBeLessThanOrEqualTo: typeof q.mustBeLessThanOrEqualTo === "number" ? q.mustBeLessThanOrEqualTo : undefined,
        mustBeBetween: Array.isArray(q.mustBeBetween) ? (q.mustBeBetween as [number, number]) : undefined,
        arguments: q.arguments && typeof q.arguments === "object" ? (q.arguments as Record<string, unknown>) : undefined,
      }))
    : [];

  return {
    filePath: full,
    id: String(doc.id ?? path.basename(full, ".yaml")),
    name: String(doc.name ?? ""),
    version: String(doc.version ?? "0.0.0"),
    status: String(doc.status ?? "draft"),
    servers,
    tables,
    quality,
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

  const declaredNames = new Set(tableSpec.properties.map((p) => p.name));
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
      const val = row[prop.name];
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
      const pkKey = JSON.stringify(pkCols.map((c) => row[c.name] ?? null));
      if (seenPk.has(pkKey) && uniquenessErrors.length < maxErrors) {
        uniquenessErrors.push(`Duplicate primary key (${pkCols.map((c) => c.name).join(",")}) at row ${i}`);
      }
      seenPk.add(pkKey);
    }

    for (const u of uniqueCols) {
      const v = row[u.name];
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
  const sqliteServer = contract.servers.find((s) => s.type === "sqlite");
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
        const live = liveCols.get(prop.name);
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
      const declaredCols = new Set(tableSpec.properties.map((p) => p.name));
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
        .filter((p) => p.primaryKey && liveCols.has(p.name))
        .sort((a, b) => (a.primaryKeyPosition ?? 99) - (b.primaryKeyPosition ?? 99))
        .map((p) => quoteIdent(p.name));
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

    // 3. Executable ODCS quality[] rules (library + read-only sql)
    for (const rule of contract.quality) {
      const severity = rule.severity ?? "error";
      if (rule.type === "library" && rule.metric) {
        const propName = typeof rule.arguments?.property === "string" ? rule.arguments.property : undefined;
        const ownerTable = propName
          ? contract.tables.find((t) => t.properties.some((p) => p.name === propName))
          : contract.tables[0];

        if (!ownerTable || !existingTables.has(ownerTable.physicalName)) {
          const check: QualityCheckResult = {
            ruleType: `library:${rule.metric}`,
            label: `${rule.metric}(${propName ?? ownerTable?.physicalName ?? "?"})`,
            severity,
            ok: false,
            observed: null,
            expected: "target table present",
            detail: "Could not resolve live target table for ODCS library quality rule.",
          };
          qualityChecks.push(check);
          if (severity === "error") errors.push(`${check.label}: ${check.detail}`);
          continue;
        }

        const tIdent = quoteIdent(ownerTable.physicalName);
        if (rule.metric === "nullValues" && propName) {
          const cIdent = quoteIdent(propName);
          const obs = Number((db.query(`SELECT COUNT(*) AS c FROM ${tIdent} WHERE ${cIdent} IS NULL`).get() as { c: number }).c);
          const evalRes = evaluateNumericAssertion(obs, rule);
          qualityChecks.push({
            ruleType: "library:nullValues",
            label: `nullValues(${ownerTable.physicalName}.${propName})`,
            severity,
            ok: evalRes.ok,
            observed: obs,
            expected: evalRes.expected,
          });
          if (!evalRes.ok && severity === "error") {
            errors.push(`ODCS quality nullValues(${ownerTable.physicalName}.${propName}) failed: observed=${obs}, expected ${evalRes.expected}`);
          }
        } else if (rule.metric === "duplicateValues" && propName) {
          const cIdent = quoteIdent(propName);
          const obs = Number(
            (db.query(`SELECT COUNT(*) - COUNT(DISTINCT ${cIdent}) AS c FROM ${tIdent}`).get() as { c: number }).c,
          );
          const evalRes = evaluateNumericAssertion(obs, rule);
          qualityChecks.push({
            ruleType: "library:duplicateValues",
            label: `duplicateValues(${ownerTable.physicalName}.${propName})`,
            severity,
            ok: evalRes.ok,
            observed: obs,
            expected: evalRes.expected,
          });
          if (!evalRes.ok && severity === "error") {
            errors.push(`ODCS quality duplicateValues(${ownerTable.physicalName}.${propName}) failed: observed=${obs}, expected ${evalRes.expected}`);
          }
        } else if (rule.metric === "rowCountMatch" && typeof rule.arguments?.source === "string") {
          const srcName = rule.arguments.source;
          if (!existingTables.has(srcName)) {
            warnings.push(`ODCS quality rowCountMatch skipped: source table '${srcName}' not present in same SQLite DB`);
            continue;
          }
          const tgtCount = Number((db.query(`SELECT COUNT(*) AS c FROM ${tIdent}`).get() as { c: number }).c);
          const srcCount = Number((db.query(`SELECT COUNT(*) AS c FROM ${quoteIdent(srcName)}`).get() as { c: number }).c);
          const delta = Math.abs(tgtCount - srcCount);
          const evalRes = evaluateNumericAssertion(delta, rule);
          qualityChecks.push({
            ruleType: "library:rowCountMatch",
            label: `rowCountMatch(${ownerTable.physicalName} vs ${srcName})`,
            severity,
            ok: evalRes.ok,
            observed: delta,
            expected: evalRes.expected,
            detail: `target=${tgtCount}, source=${srcCount}`,
          });
          if (!evalRes.ok && severity === "error") {
            errors.push(`ODCS quality rowCountMatch(${ownerTable.physicalName} vs ${srcName}) failed: delta=${delta} (target=${tgtCount}, source=${srcCount}), expected ${evalRes.expected}`);
          }
        } else if (rule.metric === "rowCount") {
          const obs = Number((db.query(`SELECT COUNT(*) AS c FROM ${tIdent}`).get() as { c: number }).c);
          const evalRes = evaluateNumericAssertion(obs, rule);
          qualityChecks.push({
            ruleType: "library:rowCount",
            label: `rowCount(${ownerTable.physicalName})`,
            severity,
            ok: evalRes.ok,
            observed: obs,
            expected: evalRes.expected,
          });
          if (!evalRes.ok && severity === "error") {
            errors.push(`ODCS quality rowCount(${ownerTable.physicalName}) failed: observed=${obs}, expected ${evalRes.expected}`);
          }
        }
      } else if (rule.type === "sql" && rule.query) {
        const trimmed = rule.query.trim();
        if (!/^(SELECT|WITH)\b/i.test(trimmed) || WRITE_SQL_RE.test(trimmed)) {
          const msg = `Blocked non-readonly ODCS SQL quality query: ${trimmed.slice(0, 100)}`;
          errors.push(msg);
          qualityChecks.push({
            ruleType: "sql",
            label: rule.description ?? "sql-assertion",
            severity: "error",
            ok: false,
            observed: null,
            expected: "read-only SELECT",
            detail: msg,
          });
          continue;
        }
        try {
          const row = db.query(trimmed).get() as Record<string, unknown> | null;
          const firstVal = row ? Object.values(row)[0] : null;
          const obs = Number(firstVal);
          const evalRes = evaluateNumericAssertion(obs, rule);
          const label = rule.description ?? trimmed.slice(0, 80);
          qualityChecks.push({
            ruleType: "sql",
            label,
            severity,
            ok: evalRes.ok,
            observed: obs,
            expected: evalRes.expected,
          });
          if (!evalRes.ok && severity === "error") {
            errors.push(`ODCS SQL quality '${label}' failed: observed=${obs}, expected ${evalRes.expected}`);
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          qualityChecks.push({
            ruleType: "sql",
            label: rule.description ?? trimmed.slice(0, 80),
            severity,
            ok: false,
            observed: null,
            expected: "valid SQL execution",
            detail,
          });
          if (severity === "error") errors.push(`ODCS SQL quality error: ${detail}`);
        }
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
