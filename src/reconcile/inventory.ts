/**
 * What the source has, and what happened to each object of it. The list comes from the dictionary of the
 * database, never from a table, and nothing here prints a value of the data.
 */
import { Database } from "bun:sqlite";
import { readColumns } from "./csv.ts";
import { checkPlainFile, InputError } from "./files.ts";
import type { Lineage } from "./lineage.ts";
import type { ManualKind, Mapping } from "./mapping.ts";
import { asciiLower, nameKey, printable, SERVER_ENGINES, showName, type Engine, type ServerEngine } from "./names.ts";
import { worst, type State } from "./report.ts";
import { quoteText } from "./sql.ts";
import type { RunStatus } from "./status.ts";

export type ObjectKind = "table" | "view" | "materialized_view" | Exclude<ManualKind, "report" | "dynamic_sql">;
export const isTableLike = (kind: string | undefined): boolean => kind === "table" || kind === "view" || kind === "materialized_view";

export interface InventoryObject {
  /** With its schema, where the database has schemas. */
  name: string[];
  kind: ObjectKind;
  columns: Array<{ name: string; type: string; nullable: boolean }>;
  primaryKey?: string[];
  uniqueKeys: string[][];
  foreignKeys: Array<{ columns: string[]; parent: string[]; parentColumns: string[] }>;
  /** Its code builds SQL while it runs, so the dictionary does not know what it reads. */
  dynamicSql: boolean;
  /** Such as "grants, row policy" for rights. Never code. */
  detail?: string;
}

export interface Inventory {
  engine: Engine;
  /** Where the list was made, for databases that have schemas of the same name in several of them. */
  database?: string;
  schemas: string[];
  objects: InventoryObject[];
  /** `to` reads or uses `from`. */
  dependencies: Array<{ from: string[]; fromKind?: string; link?: string; to: string[]; toKind?: string }>;
}

// ---------------------------------------------------------------------------------------------------
// Databases on a server: a query for the dictionary, and the reader of the result

const FIELDS = ["ITEM", "OWNER", "OBJECT_NAME", "KIND", "PART", "POS", "DETAIL", "REF_OWNER", "REF_NAME", "REF_PART", "REF_KIND"] as const;
type Field = (typeof FIELDS)[number];
const END = "end";

/** The schemas in the last line, so that a list of other schemas is not taken for this one. */
export const schemaToken = (schemas: string[]): string => [...schemas].sort().map(encodeURIComponent).join(",");

/** `EXECUTE` and `IMMEDIATE` can stand on two lines, and the dictionary has the code line by line. */
const DYNAMIC_ORACLE = "(^|[^A-Z0-9_$#])(EXECUTE[[:space:]]+IMMEDIATE|EXECUTE[[:space:]]*$|DBMS_SQL)([^A-Z0-9_$#]|$)";
const DYNAMIC = /(?:^|[^A-Z0-9_$#])(?:EXECUTE\s+IMMEDIATE|DBMS_SQL)(?:[^A-Z0-9_$#]|$)/i;
/** Parts of tables and indexes, and kinds that have a dictionary view of their own below. */
const NOT_LISTED = ["INDEX", "INDEX PARTITION", "INDEX SUBPARTITION", "TABLE PARTITION", "TABLE SUBPARTITION", "LOB", "LOB PARTITION", "LOB SUBPARTITION", "JOB", "DATABASE LINK"];
/** Objects of Oracle itself. */
const SYSTEM_OWNERS = ["SYS", "SYSTEM", "PUBLIC"];

/** One row of the list, from a query of the dictionary. What is not given stays empty. */
type Item = { item: string; values: Partial<Record<Field, string>>; from: string; distinct?: true };
interface Dictionary {
  items: Item[];
  /** The place in a key or a table, as a number to sort by. */
  position: string;
  /** What the dictionary of this database does not say. A person has to add it. */
  notes: string[];
}

const DYNAMIC_POSTGRES = "(^|[^a-z0-9_$])execute([^a-z0-9_$]|$)";
const DYNAMIC_MYSQL = "(^|[^a-z0-9_$])prepare([^a-z0-9_$]|$)";

function postgresDictionary(owners: string): Dictionary {
  const text = (e: string) => `CAST(${e} AS text)`;
  const kindOf = (c: string) => `CASE ${c}.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END`;
  const inSchemas = (n: string) => `${n}.nspname IN (${owners})`;
  // The parts of a partitioned table belong to it, as in Oracle.
  const tables = "pg_catalog.pg_class C JOIN pg_catalog.pg_namespace N ON N.oid = C.relnamespace";
  const withRows = "C.relkind IN ('r', 'p', 'f', 'v', 'm') AND NOT C.relispartition";
  const notOfExtension = (oid: string, catalog: string) => `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend E WHERE E.classid = 'pg_catalog.${catalog}'::regclass AND E.objid = ${oid} AND E.deptype = 'e')`;
  return {
    position: "CAST(COALESCE(NULLIF(POS, ''), '0') AS integer)",
    notes: ["PostgreSQL does not know which tables a function reads, or which jobs run outside of it. Add that with 'reconcile lineage --manual'.", "Objects of extensions are not listed."],
    items: [
      { item: "object", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: kindOf("C") }, from: `${tables} WHERE ${inSchemas("N")} AND C.relkind IN ('r', 'p', 'f', 'v', 'm', 'S') AND NOT C.relispartition AND ${notOfExtension("C.oid", "pg_class")}` },
      { item: "object", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("P.proname"), KIND: "CASE P.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END" }, from: `pg_catalog.pg_proc P JOIN pg_catalog.pg_namespace N ON N.oid = P.pronamespace WHERE ${inSchemas("N")} AND ${notOfExtension("P.oid", "pg_proc")}`, distinct: true },
      { item: "object", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("T.tgname"), KIND: "'TRIGGER'" }, from: `pg_catalog.pg_trigger T JOIN pg_catalog.pg_class C ON C.oid = T.tgrelid JOIN pg_catalog.pg_namespace N ON N.oid = C.relnamespace WHERE ${inSchemas("N")} AND NOT T.tgisinternal`, distinct: true },
      { item: "column", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: "pg_catalog.format_type(A.atttypid, A.atttypmod)", PART: text("A.attname"), POS: text("A.attnum"), DETAIL: "CASE WHEN A.attnotnull THEN 'N' ELSE 'Y' END" }, from: `${tables} JOIN pg_catalog.pg_attribute A ON A.attrelid = C.oid WHERE ${inSchemas("N")} AND ${withRows} AND A.attnum > 0 AND NOT A.attisdropped` },
      {
        item: "key",
        values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: "CASE K.contype WHEN 'p' THEN 'P' WHEN 'u' THEN 'U' ELSE 'R' END", PART: text("A.attname"), POS: text("X.pos"), DETAIL: text("K.conname"), REF_OWNER: `COALESCE(${text("RN.nspname")}, '')`, REF_NAME: `COALESCE(${text("RC.relname")}, '')`, REF_PART: `COALESCE(${text("RA.attname")}, '')` },
        from: `${tables} JOIN pg_catalog.pg_constraint K ON K.conrelid = C.oid AND K.contype IN ('p', 'u', 'f')
 CROSS JOIN LATERAL unnest(K.conkey) WITH ORDINALITY AS X(attnum, pos)
 JOIN pg_catalog.pg_attribute A ON A.attrelid = C.oid AND A.attnum = X.attnum
 LEFT JOIN pg_catalog.pg_class RC ON RC.oid = K.confrelid
 LEFT JOIN pg_catalog.pg_namespace RN ON RN.oid = RC.relnamespace
 LEFT JOIN pg_catalog.pg_attribute RA ON RA.attrelid = K.confrelid AND RA.attnum = K.confkey[X.pos]
 WHERE ${inSchemas("N")} AND NOT C.relispartition`,
      },
      {
        item: "dependency",
        values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: kindOf("C"), REF_OWNER: text("RN.nspname"), REF_NAME: text("RC.relname"), REF_KIND: kindOf("RC") },
        from: `${tables} JOIN pg_catalog.pg_rewrite R ON R.ev_class = C.oid
 JOIN pg_catalog.pg_depend D ON D.classid = 'pg_catalog.pg_rewrite'::regclass AND D.objid = R.oid AND D.refclassid = 'pg_catalog.pg_class'::regclass AND D.refobjid <> C.oid
 JOIN pg_catalog.pg_class RC ON RC.oid = D.refobjid
 JOIN pg_catalog.pg_namespace RN ON RN.oid = RC.relnamespace
 WHERE (${inSchemas("N")} OR ${inSchemas("RN")}) AND RN.nspname NOT IN ('pg_catalog', 'information_schema')`,
        distinct: true,
      },
      {
        item: "dependency",
        values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: kindOf("C"), REF_OWNER: text("RN.nspname"), REF_NAME: text("RP.proname"), REF_KIND: "'FUNCTION'" },
        from: `${tables} JOIN pg_catalog.pg_rewrite R ON R.ev_class = C.oid
 JOIN pg_catalog.pg_depend D ON D.classid = 'pg_catalog.pg_rewrite'::regclass AND D.objid = R.oid AND D.refclassid = 'pg_catalog.pg_proc'::regclass
 JOIN pg_catalog.pg_proc RP ON RP.oid = D.refobjid
 JOIN pg_catalog.pg_namespace RN ON RN.oid = RP.pronamespace
 WHERE (${inSchemas("N")} OR ${inSchemas("RN")}) AND RN.nspname NOT IN ('pg_catalog', 'information_schema')`,
        distinct: true,
      },
      { item: "dependency", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("T.tgname"), KIND: "'TRIGGER'", REF_OWNER: text("N.nspname"), REF_NAME: text("C.relname"), REF_KIND: kindOf("C") }, from: `${tables} JOIN pg_catalog.pg_trigger T ON T.tgrelid = C.oid WHERE ${inSchemas("N")} AND NOT T.tgisinternal`, distinct: true },
      // Only that such code is there. The code itself stays where it is.
      { item: "dynamic", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("P.proname"), KIND: "CASE P.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END" }, from: `pg_catalog.pg_proc P JOIN pg_catalog.pg_namespace N ON N.oid = P.pronamespace WHERE ${inSchemas("N")} AND P.prosrc ~* ${quoteText(DYNAMIC_POSTGRES)} AND ${notOfExtension("P.oid", "pg_proc")}`, distinct: true },
      { item: "link", values: { OWNER: "'PUBLIC'", OBJECT_NAME: text("S.srvname"), KIND: "'DATABASE LINK'" }, from: "pg_catalog.pg_foreign_server S" },
      { item: "right", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: "'GRANT'" }, from: `${tables} WHERE ${inSchemas("N")} AND ${withRows} AND C.relacl IS NOT NULL` },
      { item: "right", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: "'POLICY'" }, from: `${tables} JOIN pg_catalog.pg_policy Y ON Y.polrelid = C.oid WHERE ${inSchemas("N")}`, distinct: true },
    ],
  };
}

function mysqlDictionary(owners: string): Dictionary {
  // The views of the dictionary have several collations, which MySQL refuses to put together.
  const text = (e: string) => `CONVERT(${e} USING utf8mb4) COLLATE utf8mb4_0900_bin`;
  const from = (table: string, alias: string, schema = "TABLE_SCHEMA") => `information_schema.${table} ${alias} WHERE ${alias}.${schema} IN (${owners})`;
  const kind = (type: string) => text(`CASE ${type} WHEN 'BASE TABLE' THEN 'TABLE' ELSE 'VIEW' END`);
  return {
    position: "CAST(COALESCE(NULLIF(POS, ''), '0') AS UNSIGNED)",
    notes: ["It needs MySQL 8.0.17 or newer.", "MySQL does not know which tables a procedure or a function reads. Add that with 'reconcile lineage --manual'."],
    items: [
      { item: "object", values: { OWNER: text("T.TABLE_SCHEMA"), OBJECT_NAME: text("T.TABLE_NAME"), KIND: kind("T.TABLE_TYPE") }, from: from("TABLES", "T") },
      { item: "object", values: { OWNER: text("R.ROUTINE_SCHEMA"), OBJECT_NAME: text("R.ROUTINE_NAME"), KIND: text("R.ROUTINE_TYPE") }, from: from("ROUTINES", "R", "ROUTINE_SCHEMA") },
      { item: "object", values: { OWNER: text("G.TRIGGER_SCHEMA"), OBJECT_NAME: text("G.TRIGGER_NAME"), KIND: "'TRIGGER'" }, from: from("TRIGGERS", "G", "TRIGGER_SCHEMA") },
      { item: "job", values: { OWNER: text("E.EVENT_SCHEMA"), OBJECT_NAME: text("E.EVENT_NAME"), KIND: "'JOB'" }, from: from("EVENTS", "E", "EVENT_SCHEMA") },
      { item: "column", values: { OWNER: text("C.TABLE_SCHEMA"), OBJECT_NAME: text("C.TABLE_NAME"), KIND: text("C.COLUMN_TYPE"), PART: text("C.COLUMN_NAME"), POS: text("C.ORDINAL_POSITION"), DETAIL: text("CASE C.IS_NULLABLE WHEN 'NO' THEN 'N' ELSE 'Y' END") }, from: from("COLUMNS", "C") },
      {
        item: "key",
        // Every table can have a constraint called PRIMARY, so the name of the table belongs to it.
        values: { OWNER: text("K.TABLE_SCHEMA"), OBJECT_NAME: text("K.TABLE_NAME"), KIND: text("CASE S.CONSTRAINT_TYPE WHEN 'PRIMARY KEY' THEN 'P' WHEN 'UNIQUE' THEN 'U' ELSE 'R' END"), PART: text("K.COLUMN_NAME"), POS: text("K.ORDINAL_POSITION"), DETAIL: text("K.CONSTRAINT_NAME"), REF_OWNER: text("COALESCE(K.REFERENCED_TABLE_SCHEMA, '')"), REF_NAME: text("COALESCE(K.REFERENCED_TABLE_NAME, '')"), REF_PART: text("COALESCE(K.REFERENCED_COLUMN_NAME, '')") },
        from: `information_schema.KEY_COLUMN_USAGE K
 JOIN information_schema.TABLE_CONSTRAINTS S ON S.CONSTRAINT_SCHEMA = K.CONSTRAINT_SCHEMA AND S.CONSTRAINT_NAME = K.CONSTRAINT_NAME AND S.TABLE_SCHEMA = K.TABLE_SCHEMA AND S.TABLE_NAME = K.TABLE_NAME
 WHERE K.TABLE_SCHEMA IN (${owners}) AND S.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')`,
      },
      {
        item: "dependency",
        values: { OWNER: text("U.VIEW_SCHEMA"), OBJECT_NAME: text("U.VIEW_NAME"), KIND: "'VIEW'", REF_OWNER: text("U.TABLE_SCHEMA"), REF_NAME: text("U.TABLE_NAME"), REF_KIND: text("CASE T.TABLE_TYPE WHEN 'BASE TABLE' THEN 'TABLE' WHEN 'VIEW' THEN 'VIEW' ELSE '' END") },
        from: `information_schema.VIEW_TABLE_USAGE U
 LEFT JOIN information_schema.TABLES T ON T.TABLE_SCHEMA = U.TABLE_SCHEMA AND T.TABLE_NAME = U.TABLE_NAME
 WHERE U.VIEW_SCHEMA IN (${owners}) OR U.TABLE_SCHEMA IN (${owners})`,
      },
      { item: "dependency", values: { OWNER: text("F.TABLE_SCHEMA"), OBJECT_NAME: text("F.TABLE_NAME"), KIND: "'VIEW'", REF_OWNER: text("F.SPECIFIC_SCHEMA"), REF_NAME: text("F.SPECIFIC_NAME"), REF_KIND: "'FUNCTION'" }, from: from("VIEW_ROUTINE_USAGE", "F") },
      { item: "dependency", values: { OWNER: text("G.TRIGGER_SCHEMA"), OBJECT_NAME: text("G.TRIGGER_NAME"), KIND: "'TRIGGER'", REF_OWNER: text("G.EVENT_OBJECT_SCHEMA"), REF_NAME: text("G.EVENT_OBJECT_TABLE"), REF_KIND: "'TABLE'" }, from: from("TRIGGERS", "G", "TRIGGER_SCHEMA") },
      // Only that such code is there. The code itself stays where it is.
      { item: "dynamic", values: { OWNER: text("R.ROUTINE_SCHEMA"), OBJECT_NAME: text("R.ROUTINE_NAME"), KIND: text("R.ROUTINE_TYPE") }, from: `${from("ROUTINES", "R", "ROUTINE_SCHEMA")} AND REGEXP_LIKE(R.ROUTINE_DEFINITION, ${quoteText(DYNAMIC_MYSQL)}, 'i')` },
      { item: "right", values: { OWNER: text("P.TABLE_SCHEMA"), OBJECT_NAME: text("P.TABLE_NAME"), KIND: "'GRANT'" }, from: from("TABLE_PRIVILEGES", "P"), distinct: true },
    ],
  };
}

function duckdbDictionary(owners: string): Dictionary {
  const inSchemas = "database_name = CURRENT_DATABASE() AND TRANSLATE(schema_name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN";
  const key = (type: string, kind: string, extra: Partial<Record<Field, string>> = {}): Item => ({
    item: "key",
    values: { OWNER: "K.schema_name", OBJECT_NAME: "K.table_name", KIND: `'${kind}'`, PART: "K.constraint_column_names[K.pos]", POS: "CAST(K.pos AS VARCHAR)", DETAIL: "CAST(K.constraint_index AS VARCHAR)", ...extra },
    from: `(SELECT *, UNNEST(GENERATE_SERIES(1, LEN(constraint_column_names))) AS pos FROM duckdb_constraints() WHERE ${inSchemas} (${owners}) AND constraint_type = '${type}') K`,
  });
  return {
    position: "CAST(COALESCE(NULLIF(POS, ''), '0') AS INTEGER)",
    notes: ["It needs DuckDB 1.2 or newer.", "DuckDB does not know which tables a view or a macro reads. Add that with 'reconcile lineage --manual'."],
    items: [
      { item: "object", values: { OWNER: "schema_name", OBJECT_NAME: "table_name", KIND: "'TABLE'" }, from: `duckdb_tables() WHERE ${inSchemas} (${owners}) AND NOT internal` },
      { item: "object", values: { OWNER: "schema_name", OBJECT_NAME: "view_name", KIND: "'VIEW'" }, from: `duckdb_views() WHERE ${inSchemas} (${owners}) AND NOT internal` },
      { item: "object", values: { OWNER: "schema_name", OBJECT_NAME: "sequence_name", KIND: "'SEQUENCE'" }, from: `duckdb_sequences() WHERE ${inSchemas} (${owners})` },
      { item: "object", values: { OWNER: "schema_name", OBJECT_NAME: "function_name", KIND: "'FUNCTION'" }, from: `duckdb_functions() WHERE ${inSchemas} (${owners}) AND NOT internal`, distinct: true },
      { item: "column", values: { OWNER: "schema_name", OBJECT_NAME: "table_name", KIND: "data_type", PART: "column_name", POS: "CAST(column_index AS VARCHAR)", DETAIL: "CASE WHEN is_nullable THEN 'Y' ELSE 'N' END" }, from: `duckdb_columns() WHERE ${inSchemas} (${owners}) AND NOT internal` },
      key("PRIMARY KEY", "P"),
      key("UNIQUE", "U"),
      key("FOREIGN KEY", "R", { REF_OWNER: "K.schema_name", REF_NAME: "COALESCE(K.referenced_table, '')", REF_PART: "COALESCE(K.referenced_column_names[K.pos], '')" }),
    ],
  };
}

function snowflakeDictionary(owners: string): Dictionary {
  const from = (view: string, alias: string, schema: string) => `INFORMATION_SCHEMA.${view} ${alias} WHERE ${alias}.${schema} IN (${owners})`;
  return {
    position: "TO_NUMBER(COALESCE(NULLIF(POS, ''), '0'))",
    notes: [
      "It reads INFORMATION_SCHEMA of the current database. Run USE DATABASE first.",
      "Snowflake shows the columns of a key, who reads what, and tasks only elsewhere. Write the keys into the mapping, and add the rest with 'reconcile lineage'.",
    ],
    items: [
      { item: "object", values: { OWNER: "T.TABLE_SCHEMA", OBJECT_NAME: "T.TABLE_NAME", KIND: "CASE T.TABLE_TYPE WHEN 'VIEW' THEN 'VIEW' WHEN 'MATERIALIZED VIEW' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END" }, from: from("TABLES", "T", "TABLE_SCHEMA") },
      { item: "object", values: { OWNER: "P.PROCEDURE_SCHEMA", OBJECT_NAME: "P.PROCEDURE_NAME", KIND: "'PROCEDURE'" }, from: from("PROCEDURES", "P", "PROCEDURE_SCHEMA"), distinct: true },
      { item: "object", values: { OWNER: "F.FUNCTION_SCHEMA", OBJECT_NAME: "F.FUNCTION_NAME", KIND: "'FUNCTION'" }, from: from("FUNCTIONS", "F", "FUNCTION_SCHEMA"), distinct: true },
      { item: "object", values: { OWNER: "S.SEQUENCE_SCHEMA", OBJECT_NAME: "S.SEQUENCE_NAME", KIND: "'SEQUENCE'" }, from: from("SEQUENCES", "S", "SEQUENCE_SCHEMA") },
      { item: "column", values: { OWNER: "C.TABLE_SCHEMA", OBJECT_NAME: "C.TABLE_NAME", KIND: "C.DATA_TYPE", PART: "C.COLUMN_NAME", POS: "TO_VARCHAR(C.ORDINAL_POSITION)", DETAIL: "CASE C.IS_NULLABLE WHEN 'NO' THEN 'N' ELSE 'Y' END" }, from: from("COLUMNS", "C", "TABLE_SCHEMA") },
      // Only that such code is there. The code itself stays where it is.
      { item: "dynamic", values: { OWNER: "P.PROCEDURE_SCHEMA", OBJECT_NAME: "P.PROCEDURE_NAME", KIND: "'PROCEDURE'" }, from: `${from("PROCEDURES", "P", "PROCEDURE_SCHEMA")} AND (P.PROCEDURE_LANGUAGE <> 'SQL' OR REGEXP_INSTR(P.PROCEDURE_DEFINITION, 'EXECUTE\\\\s+IMMEDIATE', 1, 1, 0, 'i') > 0)`, distinct: true },
      { item: "right", values: { OWNER: "G.OBJECT_SCHEMA", OBJECT_NAME: "G.OBJECT_NAME", KIND: "'GRANT'" }, from: `${from("OBJECT_PRIVILEGES", "G", "OBJECT_SCHEMA")} AND G.OBJECT_TYPE IN ('TABLE', 'VIEW') AND G.PRIVILEGE_TYPE <> 'OWNERSHIP'`, distinct: true },
    ],
  };
}

const DATABASE_NAMES: Record<ServerEngine, string> = { oracle: "Oracle", postgres: "PostgreSQL", mysql: "MySQL", duckdb: "DuckDB", snowflake: "Snowflake" };

/** Names go in as text, so that none can become SQL. In MySQL, a backslash in a text would mean something else. */
const nameText = (name: string, engine: ServerEngine): string => (engine === "mysql" && name.includes("\\") ? `CONVERT(X'${Buffer.from(name, "utf8").toString("hex")}' USING utf8mb4)` : quoteText(name));

export function writeInventorySql(schemas: string[], engine: ServerEngine = "oracle"): string {
  if (schemas.length === 0) throw new InputError("The list needs at least one schema: 'source.schemas' in the mapping, or --schemas.");
  if (engine === "oracle") return writeOracleInventorySql(schemas);
  const foldedSchemas = engine === "duckdb" ? [...new Set(schemas.map(asciiLower))] : schemas;
  const owners = [...foldedSchemas].sort().map((s) => nameText(s, engine)).join(", ");
  const { items, position, notes } = { postgres: postgresDictionary, mysql: mysqlDictionary, duckdb: duckdbDictionary, snowflake: snowflakeDictionary }[engine](owners);
  const select = ({ item, values, from, distinct }: Omit<Item, "from"> & { from?: string }) =>
    `SELECT ${distinct ? "DISTINCT " : ""}${FIELDS.map((f) => `${f === "ITEM" ? quoteText(item) : (values[f] ?? "''")} AS ${f}`).join(",\n  ")}${from ? `\n FROM ${from}` : ""}`;
  // The last line says which database and which schemas this is about.
  const end = { item: END, values: { DETAIL: quoteText(`${engine}:${schemaToken(schemas)}`), ...(engine === "mysql" ? {} : { REF_OWNER: "CURRENT_DATABASE()" }) } };
  return `-- All objects of ${printable(schemas.join(", "))}, for 'reconcile inventory'.
-- It only reads the dictionary of ${DATABASE_NAMES[engine]}, never a table and never the code of a procedure.
-- It shows what this user may see. Run it as a user who may see everything in these schemas.
${notes.map((n) => `-- ${n}\n`).join("")}-- Save the whole result as CSV with its header. The last line has to be '${END}'.
SELECT ${FIELDS.join(", ")} FROM (
${[...items, end].map(select).join("\nUNION ALL\n")}
) INVENTORY
ORDER BY CASE WHEN ITEM = '${END}' THEN 1 ELSE 0 END, ITEM, OWNER, OBJECT_NAME, KIND, DETAIL, ${position}, PART;
`;
}

function writeOracleInventorySql(schemas: string[]): string {
  const list = (texts: string[]) => texts.map(quoteText).join(", ");
  const owners = list([...schemas].sort());
  const select = (item: string, values: Partial<Record<Field, string>>, rest: string, distinct = false) =>
    `SELECT ${distinct ? "DISTINCT " : ""}${FIELDS.map((f) => `${f === "ITEM" ? quoteText(item) : (values[f] ?? "''")} AS ${f}`).join(",\n  ")}\n ${rest}`;
  const parts = [
    select("object", { OWNER: "OWNER", OBJECT_NAME: "OBJECT_NAME", KIND: "OBJECT_TYPE" }, `FROM ALL_OBJECTS WHERE OWNER IN (${owners}) AND OBJECT_TYPE NOT IN (${list(NOT_LISTED)})`, true),
    select("column", { OWNER: "OWNER", OBJECT_NAME: "TABLE_NAME", KIND: "DATA_TYPE", PART: "COLUMN_NAME", POS: "TO_CHAR(COLUMN_ID)", DETAIL: "NULLABLE" }, `FROM ALL_TAB_COLUMNS WHERE OWNER IN (${owners})`),
    // A key that is switched off may have duplicates. A foreign key still says what belongs together.
    select(
      "key",
      { OWNER: "C.OWNER", OBJECT_NAME: "C.TABLE_NAME", KIND: "C.CONSTRAINT_TYPE", PART: "K.COLUMN_NAME", POS: "TO_CHAR(K.POSITION)", DETAIL: "C.CONSTRAINT_NAME", REF_OWNER: "P.OWNER", REF_NAME: "P.TABLE_NAME", REF_PART: "P.COLUMN_NAME" },
      `FROM ALL_CONSTRAINTS C
 JOIN ALL_CONS_COLUMNS K ON K.OWNER = C.OWNER AND K.CONSTRAINT_NAME = C.CONSTRAINT_NAME AND K.TABLE_NAME = C.TABLE_NAME
 LEFT JOIN ALL_CONS_COLUMNS P ON P.OWNER = C.R_OWNER AND P.CONSTRAINT_NAME = C.R_CONSTRAINT_NAME AND P.POSITION = K.POSITION
 WHERE C.OWNER IN (${owners}) AND (C.CONSTRAINT_TYPE = 'R' OR (C.CONSTRAINT_TYPE IN ('P', 'U') AND C.STATUS = 'ENABLED'))`,
    ),
    select(
      "dependency",
      { OWNER: "OWNER", OBJECT_NAME: "NAME", KIND: "TYPE", REF_OWNER: "REFERENCED_OWNER", REF_NAME: "REFERENCED_NAME", REF_PART: "REFERENCED_LINK_NAME", REF_KIND: "REFERENCED_TYPE" },
      `FROM ALL_DEPENDENCIES WHERE (OWNER IN (${owners}) OR REFERENCED_OWNER IN (${owners})) AND REFERENCED_OWNER NOT IN (${list(SYSTEM_OWNERS)})`,
    ),
    // Only that such code is there. The code itself stays where it is.
    select("dynamic", { OWNER: "OWNER", OBJECT_NAME: "NAME", KIND: "TYPE" }, `FROM ALL_SOURCE WHERE OWNER IN (${owners}) AND REGEXP_LIKE(TEXT, ${quoteText(DYNAMIC_ORACLE)}, 'i')`, true),
    select("link", { OWNER: "OWNER", OBJECT_NAME: "DB_LINK", KIND: "'DATABASE LINK'" }, `FROM ALL_DB_LINKS WHERE OWNER IN (${list([...new Set([...schemas, "PUBLIC"])].sort())})`),
    select("job", { OWNER: "OWNER", OBJECT_NAME: "JOB_NAME", KIND: "'JOB'" }, `FROM ALL_SCHEDULER_JOBS WHERE OWNER IN (${owners})`),
    select("right", { OWNER: "TABLE_SCHEMA", OBJECT_NAME: "TABLE_NAME", KIND: "'GRANT'" }, `FROM ALL_TAB_PRIVS WHERE TABLE_SCHEMA IN (${owners})`, true),
    select("right", { OWNER: "OBJECT_OWNER", OBJECT_NAME: "OBJECT_NAME", KIND: "'POLICY'" }, `FROM ALL_POLICIES WHERE OBJECT_OWNER IN (${owners})`, true),
    select(END, { DETAIL: quoteText(schemaToken(schemas)) }, "FROM DUAL"),
  ];
  return `-- All objects of ${printable(schemas.join(", "))}, for 'reconcile inventory'.
-- It only reads the dictionary of Oracle, never a table and never the code of a procedure.
-- It shows what this user may see. Run it as a user who may see everything in these schemas.
-- Save the whole result as CSV with its header. The last line has to be '${END}'.
SELECT ${FIELDS.join(", ")} FROM (
${parts.join("\nUNION ALL\n")}
) INVENTORY
ORDER BY CASE WHEN ITEM = '${END}' THEN 1 ELSE 0 END, ITEM, OWNER, OBJECT_NAME, KIND, DETAIL, TO_NUMBER(NVL(POS, '0')), PART;
`;
}

const ORACLE_KINDS: Record<string, ObjectKind> = {
  TABLE: "table", VIEW: "view", "MATERIALIZED VIEW": "materialized_view", PROCEDURE: "procedure", FUNCTION: "function", PACKAGE: "package", "PACKAGE BODY": "package",
  TRIGGER: "trigger", SEQUENCE: "sequence", SYNONYM: "synonym", JOB: "job", "DATABASE LINK": "db_link",
};
export const oracleKind = (type: string): ObjectKind => ORACLE_KINDS[type.trim().toUpperCase()] ?? "other";

const ITEMS = ["object", "column", "key", "dependency", "dynamic", "link", "job", "right"];

/** The rows of a JSON export, as a list or inside the usual wrappers of the clients. */
function rowsOfJson(content: string, what: string): string[][] {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new InputError(`${what} is not JSON.`);
  }
  const inside = (v: unknown, key: string) => (typeof v === "object" && v !== null && key in v ? (v as Record<string, unknown>)[key] : undefined);
  const first = inside(value, "results");
  const rows = Array.isArray(value) ? value : (inside(value, "rows") ?? inside(Array.isArray(first) ? first[0] : undefined, "items"));
  if (!Array.isArray(rows)) throw new InputError(`${what} has no list of rows.`);
  return rows.map((row: unknown, i) => {
    if (typeof row !== "object" || row === null || Array.isArray(row)) throw new InputError(`${what}: row ${i + 1} is not an object.`);
    const cells = new Map(Object.entries(row).map(([k, v]) => [k.toUpperCase(), v === null || v === undefined ? "" : String(v)]));
    if (!cells.has("ITEM")) throw new InputError(`${what}: row ${i + 1} has no ITEM.`);
    return FIELDS.map((f) => cells.get(f) ?? "");
  });
}

/** `postgres:public` or, from Oracle, only `SALES`. A colon in the name of a schema is written as `%3A`. */
function readToken(token: string): { engine: ServerEngine; schemas: string } {
  const engine = SERVER_ENGINES.find((e) => token.startsWith(`${e}:`));
  return engine ? { engine, schemas: token.slice(engine.length + 1) } : { engine: "oracle", schemas: token };
}

/**
 * Reads the result of `writeInventorySql`. A list that is not complete would look as if nothing were missing, and one of another
 * database would say something about the wrong objects. `any` is for when there is no mapping yet.
 */
export function parseInventory(content: string, what: string, expectedSchemas?: string[], expectedEngine: Engine | "any" = "oracle", expectedDatabase?: string): Inventory {
  let rows: string[][];
  const malformed = (row: number): never => {
    throw new InputError(`${what} has a line that does not come from our query: number ${row} after the header.`);
  };
  if (/^﻿?\s*[[{]/.test(content)) rows = rowsOfJson(content, what);
  else {
    const csv = readColumns(content, FIELDS);
    if (!csv) throw new InputError(`${what} has no header with ${FIELDS.join(", ")}. Save the result of 'reconcile inventory-sql' as CSV with its header.`);
    if (!csv.closed) throw new InputError(`${what} is not complete: it ends inside a value.`);
    const last = csv.rows.findIndex((r) => r[0]!.trim() === END);
    const uneven = csv.uneven.find((n) => last === -1 || n <= last + 1);
    if (uneven !== undefined) malformed(uneven);
    rows = csv.rows;
  }
  const read = rows.map((r) => Object.fromEntries(FIELDS.map((f, i) => [f, f === "PART" || f === "OBJECT_NAME" ? r[i]! : r[i]!.trim()])) as Record<Field, string>);
  const end = read.findIndex((r) => r.ITEM === END);
  if (end === -1) throw new InputError(`${what} is not complete: the last line is missing. Many clients show only the first lines, so export all of them.`);
  // A client can print how many rows there were. Another list behind the first one is something else.
  if (read.slice(end + 1).some((r) => r.ITEM === END || ITEMS.includes(r.ITEM))) throw new InputError(`${what} has lines after its last line. Is it the result of one query?`);
  const { engine, schemas: token } = readToken(read[end]!.DETAIL);
  if (token === "") malformed(end + 1);
  if (expectedEngine !== "any" && engine !== expectedEngine) throw new InputError(`${what} is a list of ${DATABASE_NAMES[engine]}, and the source is ${expectedEngine === "sqlite" ? "SQLite" : DATABASE_NAMES[expectedEngine]}. Write the query again and run it.`);
  const database = read[end]!.REF_OWNER;
  if (expectedDatabase !== undefined) {
    if (!database) throw new InputError(`${what} does not say which database it came from, and the mapping requires ${expectedDatabase}. Write the query again and run it.`);
    if (nameKey([database], engine) !== nameKey([expectedDatabase], engine)) throw new InputError(`${what} is a list of the database ${database}, not of ${expectedDatabase}. Run the query there.`);
  }
  let schemas: string[] = [];
  try {
    schemas = token.split(",").map(decodeURIComponent);
  } catch {
    malformed(end + 1);
  }
  const canonicalSchemas = (names: string[]) => schemaToken(engine === "duckdb" ? [...new Set(names.map(asciiLower))] : names);
  if (expectedSchemas && canonicalSchemas(expectedSchemas) !== canonicalSchemas(schemas)) throw new InputError(`${what} is the list of other schemas (${schemas.join(", ")}), not of ${expectedSchemas.join(", ")}. Write the query again and run it.`);

  const allowedSchemaKeys = new Set(schemas.map((s) => nameKey([s], engine)));
  const objects = new Map<string, InventoryObject>();
  const keyOf = (name: string[], kind: ObjectKind) => JSON.stringify([name, kind]);
  const add = (name: string[], kind: ObjectKind): InventoryObject => {
    const known = objects.get(keyOf(name, kind));
    if (known) return known;
    const object: InventoryObject = { name, kind, columns: [], uniqueKeys: [], foreignKeys: [], dynamicSql: false };
    objects.set(keyOf(name, kind), object);
    return object;
  };
  const list = read.slice(0, end);
  for (const [i, r] of list.entries()) {
    if (!ITEMS.includes(r.ITEM) || r.OWNER === "" || r.OBJECT_NAME === "") malformed(i + 1);
    if (!["dependency", "link"].includes(r.ITEM) && !allowedSchemaKeys.has(nameKey([r.OWNER], engine))) malformed(i + 1);
    const name = [r.OWNER, r.OBJECT_NAME];
    if (r.ITEM === "object" || r.ITEM === "job" || r.ITEM === "link") add(name, oracleKind(r.KIND));
    else if (r.ITEM === "dynamic") add(name, oracleKind(r.KIND)).dynamicSql = true;
    else if (r.ITEM === "right") {
      const right = add(name, "right");
      right.detail = [...new Set([...(right.detail?.split(", ") ?? []), r.KIND === "POLICY" ? "row policy" : "grants"])].sort().join(", ");
    }
  }
  // Oracle lists the table behind a materialized view under the same name.
  for (const { name, kind } of [...objects.values()]) if (kind === "materialized_view") objects.delete(keyOf(name, "table"));
  const tableOf = (r: Record<Field, string>) => (["table", "materialized_view", "view"] as const).map((k) => objects.get(keyOf([r.OWNER, r.OBJECT_NAME], k))).find((o) => o);

  const position = (r: Record<Field, string>) => Number(r.POS || 0);
  const keys = new Map<string, Array<Record<Field, string>>>();
  for (const [i, r] of list.entries()) {
    if (r.ITEM === "column") {
      if (r.PART === "") malformed(i + 1);
      tableOf(r)?.columns.push({ name: r.PART, type: r.KIND, nullable: r.DETAIL !== "N" });
    }
    if (r.ITEM === "key") {
      if (!["P", "U", "R"].includes(r.KIND) || r.PART === "") malformed(i + 1);
      const id = JSON.stringify([r.OWNER, r.OBJECT_NAME, r.DETAIL]);
      keys.set(id, [...(keys.get(id) ?? []), r]);
    }
  }
  for (const rows of keys.values()) {
    const sorted = [...rows].sort((a, b) => position(a) - position(b));
    const [table, first] = [tableOf(sorted[0]!), sorted[0]!];
    if (!table) continue;
    const columns = sorted.map((r) => r.PART);
    if (first.KIND === "P") table.primaryKey = columns;
    else if (first.KIND === "U") table.uniqueKeys.push(columns);
    // Without the rights for the parent, its name is empty.
    else if (first.REF_NAME !== "") table.foreignKeys.push({ columns, parent: [first.REF_OWNER, first.REF_NAME], parentColumns: sorted.map((r) => r.REF_PART) });
  }
  const dependencies = list
    .filter((r) => r.ITEM === "dependency")
    .map((r) => ({ from: [r.REF_OWNER, r.REF_NAME].filter((p) => p !== ""), fromKind: r.REF_KIND, ...(r.REF_PART ? { link: r.REF_PART } : {}), to: [r.OWNER, r.OBJECT_NAME], toKind: r.KIND }))
    .filter((d) => d.from.length > 0);
  return { engine, ...(database ? { database } : {}), schemas, objects: [...objects.values()], dependencies };
}

// ---------------------------------------------------------------------------------------------------
// SQLite

export function readSqliteInventory(file: string, workspace?: string): Inventory {
  if (!checkPlainFile(file, workspace)) throw new InputError(`The source '${file}' does not exist.`);
  for (const suffix of ["-wal", "-journal", "-shm"]) checkPlainFile(`${file}${suffix}`, workspace);
  const db = new Database(file, { readonly: true });
  try {
    const rows = <T>(sql: string, name: string) => db.query(sql).all(name) as T[];
    const listed = db.query("SELECT type, name, tbl_name AS owner, sql FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name, type").all() as Array<{ type: "table" | "view" | "trigger"; name: string; owner: string; sql: string | null }>;
    const dependencies: Inventory["dependencies"] = [];
    const primaryKeyOf = (table: string) =>
      rows<{ name: string; pk: number }>("SELECT name, pk FROM pragma_table_info(?)", table)
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
    const objects = listed.map(({ type, name, owner, sql }): InventoryObject => {
      const object: InventoryObject = { name: [name], kind: type, columns: [], uniqueKeys: [], foreignKeys: [], dynamicSql: type !== "table" && DYNAMIC.test(sql ?? "") };
      if (type === "trigger") {
        dependencies.push({ from: [owner], to: [name], toKind: "trigger" });
        return object;
      }
      try {
        object.columns = rows<{ name: string; type: string; notnull: number; pk: number }>('SELECT name, type, "notnull", pk FROM pragma_table_info(?)', name).map((c) => ({ name: c.name, type: c.type, nullable: c.notnull === 0 && c.pk === 0 }));
      } catch {
        // A view on a table that is gone. It is still an object of the source.
        return object;
      }
      if (type === "view") return object;
      const primary = primaryKeyOf(name);
      if (primary.length > 0) object.primaryKey = primary;
      for (const index of rows<{ name: string; unique: number; origin: string; partial: number }>('SELECT name, "unique", origin, partial FROM pragma_index_list(?) ORDER BY name', name)) {
        if (index.unique !== 1 || index.partial === 1 || index.origin === "pk") continue;
        const columns = rows<{ name: string | null }>("SELECT name FROM pragma_index_info(?) ORDER BY seqno", index.name).map((c) => c.name);
        // An index on an expression has no name for it.
        if (columns.every((c) => c !== null)) object.uniqueKeys.push(columns);
      }
      const foreign = new Map<number, Array<{ table: string; from: string; to: string | null }>>();
      for (const f of rows<{ id: number; table: string; from: string; to: string | null }>('SELECT id, "table", "from", "to" FROM pragma_foreign_key_list(?) ORDER BY id, seq', name)) foreign.set(f.id, [...(foreign.get(f.id) ?? []), f]);
      for (const parts of foreign.values()) {
        const parent = parts[0]!.table;
        // Without a column, the primary key of the parent is meant.
        object.foreignKeys.push({ columns: parts.map((p) => p.from), parent: [parent], parentColumns: parts.map((p, i) => p.to ?? primaryKeyOf(parent)[i] ?? "") });
      }
      return object;
    });
    return { engine: "sqlite", schemas: [], objects, dependencies };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------------
// Coverage

export type CoverageState = State | "out-of-scope";

export interface CoveredObject {
  object: string;
  kind: string;
  state: CoverageState;
  because: string;
  /** A person says that it is right. We have not tested it. */
  handChecked?: true;
  approvedBy?: string;
  /** The latest comparison. */
  run?: string;
  comparedAt?: string;
}

export interface Coverage {
  state: State;
  objects: CoveredObject[];
  notes: string[];
}

/** The same object, whether its schema or its database was written or not. A list is always about one database. */
export function objectKey(name: string[], engine: Engine, schemas: string[], database?: string): string {
  if (engine === "sqlite") return nameKey(name.slice(-1), engine);
  if (name.length === 3 && database !== undefined && nameKey([name[0]!], engine) === nameKey([database], engine)) return nameKey(name.slice(1), engine);
  return nameKey(name.length === 1 && schemas.length === 1 ? [schemas[0]!, ...name] : name, engine);
}

const UNANSWERED = "It uses dynamic SQL, so its lineage is unknown until a person answers what it reads and writes.";

/** Objects that reach dynamic SQL through what they use, with the name of the one that has it. */
function dynamicThrough(inventory: Inventory, isAnswered: (key: string) => boolean): Map<string, string> {
  const key = (name: string[]) => objectKey(name, inventory.engine, inventory.schemas, inventory.database);
  const users = new Map<string, string[]>();
  for (const { from, to, link } of inventory.dependencies) if (!link) users.set(key(from), [...(users.get(key(from)) ?? []), key(to)]);
  const through = new Map<string, string>();
  for (const object of inventory.objects) {
    if (!object.dynamicSql || isAnswered(key(object.name))) continue;
    const label = showName(object.name, inventory.engine);
    const open = [...(users.get(key(object.name)) ?? [])];
    while (open.length > 0) {
      const next = open.pop()!;
      if (through.has(next) || next === key(object.name)) continue;
      through.set(next, label);
      // What a person has answered is known, and so is what uses only that.
      if (!isAnswered(next)) open.push(...(users.get(next) ?? []));
    }
  }
  return through;
}

export interface CoverageOptions {
  /** What the record of runs says about the tables of the mapping. */
  runs?: RunStatus;
  /** Adds consumers that the database does not know, such as reports. */
  lineage?: Pick<Lineage, "unlistedObjects">;
  /** Objects that belong to the target, when both are in one file. */
  ignore?: string[][];
}

export function evaluateInventory(mapping: Mapping, inventory: Inventory, options: CoverageOptions = {}): Coverage {
  const { engine, schemas } = inventory;
  const database = inventory.database ?? mapping.source.database;
  const key = (name: string[]) => objectKey(name, engine, schemas, database);
  const label = (name: string[]) => showName(name, engine);
  const objects: CoveredObject[] = [];
  const notes: string[] = [];
  const tables = mapping.groups.flatMap((g) => g.tables);
  const ignored = new Set((options.ignore ?? []).map(key));
  const seen = new Set<string>();
  const usedChecks = new Set<Mapping["manualChecks"][number]>();
  const checksOf = (name: string) => mapping.manualChecks.filter((m) => key(m.name) === name);
  const isAnswered = (name: string) => checksOf(name).some((m) => m.approvedBy) || mapping.outOfScope.some((o) => o.approvedBy && key(o.name) === name);
  const through = dynamicThrough({ ...inventory, ...(database === undefined ? {} : { database }) }, isAnswered);

  const byHand = (check: Mapping["manualChecks"][number]): Pick<CoveredObject, "state" | "because" | "handChecked" | "approvedBy"> =>
    check.approvedBy
      ? { state: "matched", because: `Checked by hand, and not tested here: ${check.because}`, handChecked: true, approvedBy: check.approvedBy }
      : { state: "not-compared", because: `Checked by hand (${check.because}), but nobody approved that.` };

  for (const object of [...inventory.objects].sort((a, b) => (label(a.name) < label(b.name) ? -1 : label(a.name) > label(b.name) ? 1 : a.kind < b.kind ? -1 : 1))) {
    const own = key(object.name);
    if (ignored.has(own) && !tables.some((t) => key(t.from) === own)) continue;
    const via = through.get(own);
    const isDynamic = object.dynamicSql || via !== undefined;
    const unanswered = via === undefined || object.dynamicSql ? UNANSWERED : `It uses ${via}, which has dynamic SQL, so its lineage is unknown until a person answers what that reads and writes.`;
    const check = checksOf(own).filter((m) => m.kind === undefined || m.kind === object.kind || (m.kind === "dynamic_sql" && isDynamic)).sort((a, b) => Number(!!b.approvedBy) - Number(!!a.approvedBy))[0];
    if (check) usedChecks.add(check);
    const mapped = isTableLike(object.kind) ? tables.filter((t) => key(t.from) === own) : [];
    const left = mapping.outOfScope.find((o) => key(o.name) === own);
    if (mapped.length > 0 || left) seen.add(own);
    const add = (rest: Omit<CoveredObject, "object" | "kind">) => objects.push({ object: label(object.name), kind: object.kind, ...rest });

    if (mapped.length > 0) {
      const groups = mapped.flatMap((t) => options.runs?.groups.find((g) => g.name === t.group) ?? []);
      const status = mapped.map((t) => groups.find((g) => g.name === t.group)?.tables.find((s) => s.table === t.label && s.to === t.toLabel));
      const open = isDynamic && !check?.approvedBy ? [unanswered] : [];
      const because = [...open, ...status.flatMap((s) => (s ? s.because : ["No comparison of it is recorded."])), ...groups.flatMap((g) => g.because)];
      const last = status.find((s) => s?.run);
      add({
        // A broken relationship is a difference of its tables too.
        state: worst([...status.map((s): State => s?.state ?? "not-compared"), ...groups.map((g) => g.own), ...(open.length > 0 ? (["not-compared"] as const) : [])]),
        because: because.length > 0 ? [...new Set(because)].join(" ") : "Compared, and nothing was loaded or changed since.",
        ...(last?.run ? { run: last.run, comparedAt: last.comparedAt } : {}),
      });
    } else if (left && (!check || isTableLike(object.kind))) add(left.approvedBy ? { state: "out-of-scope", because: left.because, approvedBy: left.approvedBy } : { state: "not-compared", because: "It is out of scope, but nobody approved that." });
    else if (isTableLike(object.kind)) {
      const reasons = [
        check ? "It has rows, so a check by hand does not count. Put it in a group, or leave it out with an approval." : "The mapping does not mention it.",
        ...(isDynamic && !check?.approvedBy ? [unanswered] : []),
      ];
      add({ state: "not-compared", because: reasons.join(" ") });
    } else if (isDynamic) add(check ? byHand(check) : { state: "not-compared", because: unanswered });
    else add(check ? byHand(check) : { state: "not-compared", because: `Listed for a check by hand or a parallel run${object.detail ? ` (${object.detail})` : ""}. Nobody has recorded one in 'manual_checks'.` });
  }

  for (const t of tables) {
    if (seen.has(key(t.from))) continue;
    seen.add(key(t.from));
    objects.push({ object: t.label, kind: "table", state: "not-compared", because: "The mapping names it, and the list of the source does not have it. Is its schema missing, or a right to see it?" });
  }
  for (const o of mapping.outOfScope) if (!seen.has(key(o.name))) notes.push(`${o.label} is out of scope, but the source does not have it.`);
  for (const check of mapping.manualChecks) {
    if (usedChecks.has(check)) continue;
    // The database does not know reports and applications. A procedure it does not know is a mistake in the mapping.
    if (check.kind === undefined || check.kind === "report" || check.kind === "other") objects.push({ object: check.label, kind: check.kind ?? "other", ...byHand(check) });
    else notes.push(`${check.label} (${check.kind}) is in 'manual_checks', but the source does not have it.`);
  }
  const listed = new Set(inventory.objects.map((o) => key(o.name)));
  for (const { name, parts, kind } of options.lineage?.unlistedObjects ?? []) {
    if (!listed.has(key(parts))) objects.push({ object: name, kind: kind ?? "other", state: "not-compared", because: "The lineage names it, and the mapping does not say what happens to it." });
  }
  return { state: worst(objects.flatMap((o) => (o.state === "out-of-scope" ? [] : [o.state]))), objects, notes };
}
