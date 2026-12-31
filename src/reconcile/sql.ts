/**
 * Writes the queries for databases on a server. A person or CI runs them with their own client, so we need
 * no driver and no password.
 *
 * One group is one statement: a database reads everything in a statement as of the same moment, so orders
 * and customers fit together even while others write.
 */
import { checksOf, dateLength, NO_VALUE, sideOf, type Check } from "./checks.ts";
import type { Group, KeyType, Mapping, SliceSize } from "./mapping.ts";
import { readMoment } from "./moments.ts";
import { printable, quoteName, type ServerEngine } from "./names.ts";

interface Dialect {
  /** The value as text, the same in every database. */
  text(column: string, type: KeyType): string;
  /** The first characters of a date: `2027-01`. */
  slice(column: string, size: SliceSize): string;
  number(expression: string): string;
  /** `between` can have a line break: SQL*Plus refuses long lines. */
  concat(parts: string[], between?: string): string;
  /** How many characters a text has, as text. */
  length(text: string): string;
  /** A sum over all rows, so the order of the rows does not matter. */
  checksum(text: string): string;
  /** The end of a query without a table. */
  noTable: string;
}

/** 12 hexadecimal digits of the MD5 of the UTF-8 text, as a number: the sum stays exact for more rows than anyone has. */
const DIGITS = 12;
const HEX = "X".repeat(DIGITS);
const bars = (parts: string[], between = " ") => parts.join(`${between}|| `);

type Formats = Partial<Record<KeyType, string>>;
/** Six fractional digits preserve microsecond timestamp precision identically across all server engines. */
const ISO_FF6: Formats = { date: "YYYY-MM-DD", timestamp: "YYYY-MM-DD HH24:MI:SS.FF6" };
const ISO_US: Formats = { date: "YYYY-MM-DD", timestamp: "YYYY-MM-DD HH24:MI:SS.US" };
const isoSlice = (size: SliceSize) => "YYYY-MM-DD".slice(0, dateLength(size));
const PERCENT_SLICES: Record<SliceSize, string> = { year: "%Y", month: "%Y-%m", day: "%Y-%m-%d" };
/** How each type becomes text: with a format, without the spaces that CHAR adds at the end, or as it is. */
const textWith = (formats: Formats, format: (column: string, format: string) => string, plain: (column: string) => string) => (c: string, type: KeyType) =>
  type === "char" ? `RTRIM(${plain(c)})` : formats[type] ? format(c, formats[type]) : plain(c);
/** Without it, MySQL takes `a` and `A`, and texts that differ only in the spaces at their end, for the same. */
const exact = (text: string) => `CONVERT(${text} USING utf8mb4) COLLATE utf8mb4_0900_bin`;

const DIALECTS: Record<ServerEngine, Dialect> = {
  oracle: {
    text: (c, type) => (type === "char" ? `RTRIM(${c})` : ISO_FF6[type] ? `TO_CHAR(${c}, '${ISO_FF6[type]}')` : `TO_CHAR(${c})`),
    slice: (c, size) => `TO_CHAR(${c}, '${isoSlice(size)}')`,
    // The settings of the session decide about the decimal sign otherwise.
    number: (e) => `TO_CHAR(${e}, 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,''')`,
    concat: bars,
    length: (t) => `TO_CHAR(LENGTH(${t}))`,
    // The others hash UTF-8, and the database can have another character set.
    checksum: (t) => `SUM(TO_NUMBER(SUBSTR(RAWTOHEX(STANDARD_HASH(CONVERT(${t}, 'AL32UTF8'), 'MD5')), 1, ${DIGITS}), '${HEX}'))`,
    noTable: " FROM DUAL",
  },
  snowflake: {
    text: (c, type) => (type === "char" ? `RTRIM(${c})` : ISO_FF6[type] ? `TO_VARCHAR(${c}, '${ISO_FF6[type]}')` : `TO_VARCHAR(${c})`),
    slice: (c, size) => `TO_CHAR(${c}, '${isoSlice(size)}')`,
    number: (e) => `COALESCE(TO_VARCHAR(${e}), '')`,
    concat: bars,
    length: (t) => `TO_VARCHAR(LENGTH(${t}))`,
    checksum: (t) => `SUM(TO_NUMBER(UPPER(SUBSTR(MD5(${t}), 1, ${DIGITS})), '${HEX}'))`,
    noTable: "",
  },
  postgres: {
    text: textWith(ISO_US, (c, format) => `TO_CHAR(${c}, '${format}')`, (c) => `CAST(${c} AS text)`),
    slice: (c, size) => `TO_CHAR(${c}, '${isoSlice(size)}')`,
    number: (e) => `COALESCE(CAST(${e} AS text), '')`,
    concat: bars,
    length: (t) => `CAST(LENGTH(${t}) AS text)`,
    // 48 bits of 64, so the number is never negative.
    checksum: (t) => `SUM(('x' || SUBSTR(MD5(CONVERT_TO(${t}, 'UTF8')), 1, ${DIGITS}))::bit(${DIGITS * 4})::bigint)`,
    noTable: "",
  },
  mysql: {
    text: (c, type) => exact(textWith({ date: "%Y-%m-%d", timestamp: "%Y-%m-%d %H:%i:%s.%f" }, (x, format) => `DATE_FORMAT(${x}, '${format}')`, (x) => x)(c, type)),
    slice: (c, size) => exact(`DATE_FORMAT(${c}, '${PERCENT_SLICES[size]}')`),
    number: (e) => `COALESCE(CAST(${e} AS CHAR), '')`,
    // Two bars mean OR here.
    concat: (parts, between = " ") => `CONCAT(${parts.join(`,${between}`)})`,
    length: (t) => `CAST(CHAR_LENGTH(${t}) AS CHAR)`,
    checksum: (t) => `SUM(CAST(CONV(SUBSTRING(MD5(CONVERT(${t} USING utf8mb4)), 1, ${DIGITS}), 16, 10) AS DECIMAL(38, 0)))`,
    noTable: "",
  },
  duckdb: {
    text: textWith({ date: "%Y-%m-%d", timestamp: "%Y-%m-%d %H:%M:%S.%f" }, (c, format) => `STRFTIME(CAST(${c} AS TIMESTAMP), '${format}')`, (c) => `CAST(${c} AS VARCHAR)`),
    slice: (c, size) => `STRFTIME(CAST(${c} AS TIMESTAMP), '${PERCENT_SLICES[size]}')`,
    number: (e) => `COALESCE(CAST(${e} AS VARCHAR), '')`,
    concat: bars,
    length: (t) => `CAST(LENGTH(${t}) AS VARCHAR)`,
    checksum: (t) => `SUM(CAST(('0x' || SUBSTR(MD5(${t}), 1, ${DIGITS})) AS UBIGINT))`,
    noTable: "",
  },
};

export const quoteText = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * The text that is hashed for a key: `N` for NULL, or `V`, the number of characters, a colon and the value, with `|` between the
 * columns. The number says where a value ends, so no value can look like the border between two columns, or like NULL.
 * `SqliteFile` calculates the same.
 */
const keyText = (columns: string[], sql: Dialect) => {
  const parts = columns.map((c) => `CASE WHEN ${c} IS NULL THEN 'N' ELSE ${sql.concat(["'V'", sql.length(c), "':'", c])} END`);
  return parts.length === 1 ? parts[0]! : sql.concat(parts.flatMap((p, i) => (i > 0 ? ["'|'", p] : [p])), "\n    ");
};

interface End {
  table: string;
  column: string;
  only?: string;
}

/** Conditions stand on their own lines, because they can end with a comment. */
export const where = (only?: string): string => (only ? ` WHERE (\n${only.replace(/\n\s*\n/g, "\n").trim()}\n)` : "");

/** From the child rows whose value the parent does not have. Rows that are left out on purpose are left out here too. */
export const brokenRows = (child: End, parent: End): string =>
  ` FROM ${child.table} C${where(child.only) || " WHERE 1 = 1"} AND C.${child.column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${parent.table} P${where(parent.only) || " WHERE 1 = 1"} AND P.${parent.column} = C.${child.column})`;

/** The part of a line that says that a check ran, also when it found no rows. */
export const DONE = "__done__";
export const DONE_RESULT = "ok=1";

function select(check: Check, which: "source" | "target", mapping: Mapping): string {
  const engine = mapping[which].engine as ServerEngine;
  const sql = DIALECTS[engine];
  // Oracle takes an empty text for NULL, so it has to be the same on the other side. Without Oracle, one that became the other is a difference.
  const isWithOracle = mapping.source.engine === "oracle" || mapping.target.engine === "oracle";
  const text = (column: string, type: KeyType) => (isWithOracle && engine !== "oracle" ? `NULLIF(${sql.text(column, type)}, '')` : sql.text(column, type));
  const name = (parts: string[]) => quoteName(parts, engine);
  const measure = (label: string, expression: string) => sql.concat([`'${label}='`, sql.number(expression)]);
  const together = (measures: string[]) => (measures.length === 1 ? measures[0]! : sql.concat(measures, "\n  "));
  // Several lines, because SQL*Plus refuses long ones.
  const row = (part: string, result: string, rest: string) => `SELECT ${quoteText(check.id)} AS CHECK_ID,\n  ${part} AS PART,\n  ${result} AS RESULT\n ${rest}`;
  if (check.kind === "figure") {
    // SQL*Plus ends a statement at an empty line.
    const query = (which === "source" ? check.figure.sourceSql : check.figure.targetSql).replace(/\n\s*\n/g, "\n");
    return row(text("PART", "text"), measure("value", "RESULT"), ` FROM (\n${query}\n) FIGURE`);
  }
  if (check.kind === "relation") {
    const { child, parent } = check.relation;
    const [c, p] = [sideOf(child.table, which, mapping), sideOf(parent.table, which, mapping)];
    return row("''", measure("broken", "COUNT(*)"), brokenRows({ table: name(c.name), column: name([c.column(child.column)]), only: c.onlyRows }, { table: name(p.name), column: name([p.column(parent.column)]), only: p.onlyRows }));
  }
  const side = sideOf(check.table, which, mapping);
  const column = (c: string) => name([side.column(c)]);
  const all = ` FROM ${name(side.name)}`;
  const from = `${all}${where(side.onlyRows)}`;
  const rows = measure("rows", "COUNT(*)");
  if (check.kind === "left-out") return row("''", rows, all);
  /** One line for each slice or group. MySQL wants the whole expression in GROUP BY. */
  const each = (by: string, measures: string[]) => {
    const part = `COALESCE(${by}, '${NO_VALUE}')`;
    return row(part, together(measures), `${from} GROUP BY ${engine === "mysql" ? part : by}`);
  };
  if (check.kind === "counts") {
    const { key, slices } = check.table;
    const measures = [rows, ...(key.length > 0 ? [measure(";keys", sql.checksum(keyText(key.map((k) => text(column(k.column), k.type)), sql)))] : [])];
    return slices ? each(sql.slice(column(slices.by), slices.size), measures) : row("''", together(measures), from);
  }
  const { total } = check;
  return each(total.size ? sql.slice(column(total.by), total.size) : text(column(total.by), "text"), [rows, ...total.sum.map((s, i) => measure(`;sum${i + 1}`, `SUM(${column(s)})`))]);
}

export const END = "end";

/** Which run a query belongs to, and which moment it shows. Without both, its result only says its mapping. */
export interface Tracking {
  /** As in the record of runs: letters, digits and `. _ : -`. */
  run?: string;
  cutOff?: string;
}
const NOTHING = "-";
export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
/** No part has a slash, and no separator of a CSV file is in it. */
const writeTracking = (sha: string, group: string, side: string, { run, cutOff }: Tracking): string => (run || cutOff ? [sha, group, side, run ?? NOTHING, cutOff ?? NOTHING].join("/") : sha);

export function readTracking(text: string): Tracking & { sha: string; tracked: boolean; group?: string; side?: string } {
  const [sha = "", group, side, run, cutOff, ...rest] = text.split("/");
  if (group === undefined) return { sha, tracked: false };
  const given = (part: string | undefined) => (part === undefined || part === NOTHING ? undefined : part);
  const ours = rest.length === 0 && cutOff !== undefined && (run === NOTHING || RUN_ID.test(run!)) && (cutOff === NOTHING || readMoment(cutOff) !== undefined);
  // What we did not write belongs to no mapping.
  return { sha: ours ? sha : "", tracked: true, group, side, run: given(run), cutOff: given(cutOff) };
}

export function writeSql(mapping: Mapping, group: Group, which: "source" | "target", tracking: Tracking = {}): string {
  const engine = mapping[which].engine as ServerEngine;
  const { noTable } = DIALECTS[engine];
  const checks = checksOf(group);
  const what = (c: Check) => (c.kind === "relation" ? c.relation.label : c.kind === "figure" ? c.figure.name : c.table.label);
  return `-- ${group.name}: the ${which} (${engine}), for the mapping ${mapping.sha}.
-- It only reads. Save the whole result as CSV with its header, as ${group.name}.${which}.csv.
-- The last line has to be '${END}'. Without it, the client has cut the result off.
${engine === "mysql" ? "-- It needs MySQL 8.0.17 or newer.\n" : ""}${tracking.run ? `-- Run ${printable(tracking.run)}.\n` : ""}${tracking.cutOff ? `-- Read the database as of ${printable(tracking.cutOff)}: with a query as of that moment, a copy that stands still, or while nothing is written.\n` : ""}SELECT CHECK_ID, PART, RESULT FROM (
${checks.map((c) => `-- ${c.kind}: ${printable(what(c))}\n${select(c, which, mapping)}\nUNION ALL\nSELECT ${quoteText(c.id)} AS CHECK_ID, '${DONE}' AS PART, '${DONE_RESULT}' AS RESULT${noTable}`).join("\nUNION ALL\n")}
UNION ALL
SELECT '${END}' AS CHECK_ID, '' AS PART, ${quoteText(writeTracking(mapping.sha, group.name, which, tracking))} AS RESULT${noTable}
) MEASURED
ORDER BY CASE WHEN CHECK_ID = '${END}' THEN 1 ELSE 0 END, CHECK_ID, PART;
`;
}
