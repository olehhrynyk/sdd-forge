import path from "node:path";
import { RUNTIME_VALUE, readable, textsInCode } from "./strings-in-code.ts";

export interface SqlCheckFinding {
  rule:
    | "no_select_star"
    | "idempotent_write_required"
    | "no_nondeterministic_date"
    | "ddl_idempotent_create_table"
    | "ddl_primary_key_required"
    | "no_destructive_ddl"
    | "no_raw_pii_in_target_model"
    | "no_implicit_comma_join";
  severity: "error" | "warning";
  file: string;
  message: string;
}

export interface SqlCheckResult {
  ok: boolean;
  statementsChecked: number;
  findings: SqlCheckFinding[];
}

const MASKED_COL_RE = /(?:_hash|_hashed|_masked|_token|_redacted)$/i;

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ");
}

const NAME = String.raw`(?:[\w$.]|"[^"]+"|\`[^\`]+\`)+`;
/**
 * A statement that changes tables or their data. The word after the name has to fit too, so that "DROP TABLE is not allowed"
 * in a message is not taken for SQL.
 */
const WRITE_RE = new RegExp(
  String.raw`^(?:WITH\b[\s\S]+?\)\s*)?(?:${[
    String.raw`CREATE\s+(?:OR\s+REPLACE\s+)?(?:\w+\s+){0,2}?(?:TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}\s*(?:\(|(?:AS|USING|LIKE|CLONE|PARTITIONED)\b|${RUNTIME_VALUE})`,
    String.raw`(?:DROP|TRUNCATE)\s+TABLE\s+(?:IF\s+EXISTS\s+)?${NAME}(?:\s*,\s*${NAME})*(?:\s+(?:CASCADE|RESTRICT|PURGE))?\s*$`,
    String.raw`(?:INSERT\s+(?:OR\s+\w+\s+)?(?:INTO|OVERWRITE)|REPLACE\s+INTO)\s+(?:TABLE\s+)?${NAME}\s*(?:\(|(?:VALUES|SELECT|DEFAULT|WITH|PARTITION|AS)\b|${RUNTIME_VALUE})`,
    String.raw`MERGE\s+INTO\s+${NAME}\s[\s\S]*?\bUSING\b`,
    String.raw`DELETE\s+FROM\s+${NAME}(?:\s+(?:AS\s+)?\w+)?\s*(?:$|(?:WHERE|USING)\b)`,
  ].join("|")})`,
  "i",
);
/** "Delete from basket" is a button. */
const isSqlWrite = (statement: string) => WRITE_RE.test(statement) && !/^[A-Z][a-z]/.test(statement);

/** Source code can be a text too, for example in a script that writes a test. The SQL in there belongs to that code. */
const SQL_START_RE = /^(?:ALTER|BEGIN|COMMIT|CREATE|DECLARE|DELETE|DROP|EXPLAIN|GRANT|INSERT|MERGE|PRAGMA|REPLACE|SELECT|SET|START|TRUNCATE|UPDATE|USE|WITH)\b/i;
const hasSqlWrite = (text: string) => {
  const statements = splitStatements(text);
  return SQL_START_RE.test(statements[0] ?? "") && statements.some(isSqlWrite);
};

/** `{table}` for `.format()`, `%s` and `%(table)s` stand for a value that is filled in later. */
const withRuntimeValues = (text: string) => text.replace(/\{(\w*)\}|%\((\w+)\)s|%s\b/g, (_, braces?: string, percent?: string) => RUNTIME_VALUE + (braces ?? percent ?? ""));

/** Each block is a file of SQL, or one text with SQL in a source file. */
function extractSqlBlocks(filePath: string, content: string): { isStandaloneSql: boolean; blocks: string[] } {
  if (path.extname(filePath).toLowerCase() === ".sql") return { isStandaloneSql: true, blocks: [content] };
  const blocks = (textsInCode(filePath, content) ?? []).map(withRuntimeValues).filter(hasSqlWrite);
  return { isStandaloneSql: false, blocks };
}

const CREATE_TABLE_RE = new RegExp(String.raw`^\s*CREATE\s+(OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(${NAME})\s*\(([\s\S]*)\)`, "i");
const DELETE_RE = new RegExp(String.raw`^DELETE\s+FROM\s+(${NAME})`, "i");
const INSERT_RE = new RegExp(String.raw`^INSERT\s+INTO\s+(?:TABLE\s+)?(${NAME})`, "i");
const plainName = (name = "") => name.replace(/["`]/g, "").toLowerCase();

function splitStatements(sql: string): string[] {
  return stripSqlComments(sql)
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

function isTestFile(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/").toLowerCase();
  return (
    norm.startsWith("tests/") ||
    norm.includes("/tests/") ||
    norm.includes(".test.") ||
    norm.includes(".spec.") ||
    norm.includes("seed-db")
  );
}

/**
 * Deterministic static analyzer for SQL creation (DDL), transform (DML), and data-model hygiene.
 * Enforces Data Engineering & Open Data Product guardrails without requiring an LLM.
 */
export function checkSqlAndDataModel(
  relPath: string,
  content: string,
  options?: { piiCandidates?: string[] },
): SqlCheckResult {
  const findings: SqlCheckFinding[] = [];
  if (isTestFile(relPath)) {
    return { ok: true, statementsChecked: 0, findings };
  }

  const { isStandaloneSql, blocks } = extractSqlBlocks(relPath, content);
  const piiSet = new Set((options?.piiCandidates ?? []).map((c) => c.toLowerCase()));
  let statementsChecked = 0;
  // Code runs the DELETE and the INSERT of one write as two texts, and not always in the order they are written down
  const cleared = new Set(blocks.flatMap(splitStatements).flatMap((stmt) => plainName(DELETE_RE.exec(stmt)?.[1]) || []));

  for (const block of blocks) {
    const statements = splitStatements(block);
    const hasDeleteBefore = statements.some((s) => /^DELETE\s+FROM\b/i.test(s));

    for (const stmt of statements) {
      statementsChecked++;

      // 1. No SELECT * in standalone SQL models or inside CREATE/INSERT/MERGE DDL/DML (allow COUNT(*))
      const isModelDmlOrDdl =
        isStandaloneSql ||
        /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW)|INSERT\s+(?:OR\s+\w+\s+)?INTO|MERGE\s+INTO)\b/i.test(stmt);
      if (isModelDmlOrDdl && /\bSELECT\s+(?:DISTINCT\s+)?(?:[a-zA-Z0-9_]+\.)?\*(?!\s*\))/i.test(stmt)) {
        findings.push({
          rule: "no_select_star",
          severity: "error",
          file: relPath,
          message: "Avoid 'SELECT *' in SQL models/DDL; list explicit columns to honor ODCS contracts and prevent accidental PII leakage.",
        });
      }

      // 2. Idempotent writes required (reject blind INSERT INTO without ON CONFLICT / OR REPLACE / MERGE / partition DELETE)
      if (/^\s*INSERT\s+INTO\b/i.test(stmt)) {
        const isIdempotent =
          /\bON\s+CONFLICT\b/i.test(stmt) ||
          /\bON\s+DUPLICATE\s+KEY\b/i.test(stmt) ||
          hasDeleteBefore ||
          cleared.has(plainName(INSERT_RE.exec(stmt)?.[1]));
        if (!isIdempotent) {
          findings.push({
            rule: "idempotent_write_required",
            severity: "error",
            file: relPath,
            message: "Non-idempotent 'INSERT INTO' detected; use MERGE, INSERT ... ON CONFLICT DO UPDATE, or atomic partition overwrite.",
          });
        }
      }

      // 3. Deterministic backfill safety (reject CURRENT_DATE / NOW() / GETDATE() in WHERE filters)
      if (/\bWHERE\b[\s\S]*\b(?:CURRENT_DATE\b|NOW\s*\(\s*\)|GETDATE\s*\(\s*\)|CURRENT_TIMESTAMP\b)/i.test(stmt)) {
        findings.push({
          rule: "no_nondeterministic_date",
          severity: "error",
          file: relPath,
          message: "Non-deterministic date/time function (CURRENT_DATE / NOW() / CURRENT_TIMESTAMP) in WHERE clause breaks historical backfills; parameterize run_date_utc instead.",
        });
      }

      // 4. Destructive DDL guard (reject unguarded DROP TABLE without IF EXISTS or TRUNCATE TABLE)
      if (/\bDROP\s+TABLE\s+(?!IF\s+EXISTS\b)/i.test(stmt) || /\bTRUNCATE\s+TABLE\b/i.test(stmt)) {
        findings.push({
          rule: "no_destructive_ddl",
          severity: "error",
          file: relPath,
          message: "Unguarded destructive DDL ('DROP TABLE' without IF EXISTS or 'TRUNCATE TABLE') forbidden in production models.",
        });
      }

      // 5. CREATE TABLE DDL checks (idempotency + PRIMARY KEY + raw PII column check)
      const createTableMatch = CREATE_TABLE_RE.exec(stmt);
      if (createTableMatch) {
        const hasOrReplace = Boolean(createTableMatch[1]);
        const hasIfNotExists = Boolean(createTableMatch[2]);
        const tableName = readable(createTableMatch[3].replaceAll('"', "").replaceAll("`", ""));
        const colsBody = createTableMatch[4];

        if (!hasOrReplace && !hasIfNotExists) {
          findings.push({
            rule: "ddl_idempotent_create_table",
            severity: "error",
            file: relPath,
            message: `CREATE TABLE '${tableName}' must use 'IF NOT EXISTS' or 'CREATE OR REPLACE TABLE' for safe re-runs.`,
          });
        }

        // Columns that are put in when the program runs can have the key, nobody can tell from here
        const hasUnknownColumns = colsBody.split(",").some((c) => new RegExp(`^${RUNTIME_VALUE}\\w*$`).test(c.trim()));
        if (!/\bPRIMARY\s+KEY\b/i.test(colsBody) && !/\bUNIQUE\b/i.test(colsBody) && !hasUnknownColumns) {
          const isMartOrDim = /(?:^|\.)(?:mart_|dim_|fct_|fact_|stg_)/i.test(tableName);
          findings.push({
            rule: "ddl_primary_key_required",
            severity: isMartOrDim ? "error" : "warning",
            file: relPath,
            message: `CREATE TABLE '${tableName}' declares no PRIMARY KEY or UNIQUE grain constraint.`,
          });
        }

        // Check declared column definitions against flagged raw PII candidates
        if (piiSet.size > 0) {
          const colDefs = colsBody.split(",").map((c) => c.trim());
          for (const def of colDefs) {
            const colMatch = def.match(/^["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s+/);
            if (!colMatch) continue;
            const colName = colMatch[1].toLowerCase();
            if (piiSet.has(colName) && !MASKED_COL_RE.test(colName)) {
              findings.push({
                rule: "no_raw_pii_in_target_model",
                severity: "error",
                file: relPath,
                message: `CREATE TABLE '${tableName}' exposes flagged raw PII column '${colName}'; hash, mask, tokenize, or exclude it.`,
              });
            }
          }
        }
      }

      // 6. Implicit comma join warning (FROM a, b)
      if (/\bFROM\s+[a-zA-Z0-9_."`]+(?:\s+(?:AS\s+)?[a-zA-Z0-9_]+)?\s*,\s*[a-zA-Z0-9_."`]+/i.test(stmt)) {
        findings.push({
          rule: "no_implicit_comma_join",
          severity: "warning",
          file: relPath,
          message: "Implicit comma join detected ('FROM a, b'); use explicit INNER JOIN / LEFT JOIN with ON condition.",
        });
      }
    }
  }

  return {
    ok: findings.every((f) => f.severity !== "error"),
    statementsChecked,
    findings,
  };
}
