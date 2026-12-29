/**
 * Writes the queries for Oracle and Snowflake. A person or CI runs them with their own client, so we need
 * no driver and no password.
 *
 * One group is one statement: a database reads everything in a statement as of the same moment, so orders
 * and customers fit together even while others write.
 */
import { checksOf, dateLength, NO_VALUE, sideOf, type Check } from "./checks.ts";
import type { Group, KeyType, Mapping, SliceSize } from "./mapping.ts";
import { readMoment } from "./moments.ts";
import { printable, quoteName, type Engine } from "./names.ts";

type Server = Exclude<Engine, "sqlite">;

interface Dialect {
  /** The value as text, the same in every database. */
  text(column: string, type: KeyType): string;
  number(expression: string): string;
  /** A sum over all rows, so the order of the rows does not matter. */
  checksum(text: string): string;
  /** The end of a query without a table. */
  noTable: string;
}

const DATE_FORMATS: Partial<Record<KeyType, string>> = { date: "YYYY-MM-DD", timestamp: "YYYY-MM-DD HH24:MI:SS" };
/** 12 hexadecimal digits of an MD5: the sum stays exact for more rows than anyone has. */
const HEX = "XXXXXXXXXXXX";

const DIALECTS: Record<Server, Dialect> = {
  oracle: {
    text: (c, type) => (type === "char" ? `RTRIM(${c})` : DATE_FORMATS[type] ? `TO_CHAR(${c}, '${DATE_FORMATS[type]}')` : `TO_CHAR(${c})`),
    // The settings of the session decide about the decimal sign otherwise.
    number: (e) => `TO_CHAR(${e}, 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,''')`,
    // Snowflake hashes UTF-8, and the database can have another character set.
    checksum: (t) => `SUM(TO_NUMBER(SUBSTR(RAWTOHEX(STANDARD_HASH(CONVERT(${t}, 'AL32UTF8'), 'MD5')), 1, ${HEX.length}), '${HEX}'))`,
    noTable: " FROM DUAL",
  },
  snowflake: {
    // Oracle has no empty text, only NULL.
    text: (c, type) => `NULLIF(${type === "char" ? `RTRIM(${c})` : DATE_FORMATS[type] ? `TO_VARCHAR(${c}, '${DATE_FORMATS[type]}')` : `TO_VARCHAR(${c})`}, '')`,
    number: (e) => `COALESCE(TO_VARCHAR(${e}), '')`,
    checksum: (t) => `SUM(TO_NUMBER(UPPER(SUBSTR(MD5(${t}), 1, ${HEX.length})), '${HEX}'))`,
    noTable: "",
  },
};

export const quoteText = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** The text that is hashed for a key. NULL and the border between two columns stay visible. */
const keyText = (parts: string[]) => parts.map((p) => `CASE WHEN ${p} IS NULL THEN 'N' ELSE 'V' || ${p} END`).join("\n    || CHR(31) || ");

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

function select(check: Check, which: "source" | "target", mapping: Mapping, sql: Dialect): string {
  // Several lines, because SQL*Plus refuses long ones.
  const row = (part: string, result: string, rest: string) => `SELECT ${quoteText(check.id)} AS CHECK_ID,\n  ${part} AS PART,\n  ${result} AS RESULT\n ${rest}`;
  if (check.kind === "figure") {
    // SQL*Plus ends a statement at an empty line.
    const query = (which === "source" ? check.figure.sourceSql : check.figure.targetSql).replace(/\n\s*\n/g, "\n");
    return row(sql.text("PART", "text"), `'value=' || ${sql.number("RESULT")}`, ` FROM (\n${query}\n) FIGURE`);
  }
  if (check.kind === "relation") {
    const { child, parent } = check.relation;
    const [c, p] = [sideOf(child.table, which, mapping), sideOf(parent.table, which, mapping)];
    const [childColumn, parentColumn] = [quoteName([c.column(child.column)]), quoteName([p.column(parent.column)])];
    return row("''", `'broken=' || ${sql.number("COUNT(*)")}`, brokenRows({ table: quoteName(c.name), column: childColumn, only: c.onlyRows }, { table: quoteName(p.name), column: parentColumn, only: p.onlyRows }));
  }
  const side = sideOf(check.table, which, mapping);
  const column = (c: string) => quoteName([side.column(c)]);
  const all = ` FROM ${quoteName(side.name)}`;
  const from = `${all}${where(side.onlyRows)}`;
  const slice = (by: string, size: SliceSize) => `TO_CHAR(${column(by)}, '${"YYYY-MM-DD".slice(0, dateLength(size))}')`;
  const rows = `'rows=' || ${sql.number("COUNT(*)")}`;
  if (check.kind === "left-out") return row("''", rows, all);
  if (check.kind === "counts") {
    const { key, slices } = check.table;
    const keys = key.length > 0 ? `\n  || ';keys=' || ${sql.number(sql.checksum(keyText(key.map((k) => sql.text(column(k.column), k.type)))))}` : "";
    const by = slices && slice(slices.by, slices.size);
    return row(by ? `COALESCE(${by}, '${NO_VALUE}')` : "''", `${rows}${keys}`, `${from}${by ? ` GROUP BY ${by}` : ""}`);
  }
  const { total } = check;
  const by = total.size ? slice(total.by, total.size) : sql.text(column(total.by), "text");
  const sums = total.sum.map((s, i) => `\n  || ';sum${i + 1}=' || ${sql.number(`SUM(${column(s)})`)}`).join("");
  return row(`COALESCE(${by}, '${NO_VALUE}')`, `${rows}${sums}`, `${from} GROUP BY ${by}`);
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
  const engine = mapping[which].engine as Server;
  const sql = DIALECTS[engine];
  const checks = checksOf(group);
  const what = (c: Check) => (c.kind === "relation" ? c.relation.label : c.kind === "figure" ? c.figure.name : c.table.label);
  return `-- ${group.name}: the ${which} (${engine}), for the mapping ${mapping.sha}.
-- It only reads. Save the whole result as CSV with its header, as ${group.name}.${which}.csv.
-- The last line has to be '${END}'. Without it, the client has cut the result off.
${tracking.run ? `-- Run ${printable(tracking.run)}.\n` : ""}${tracking.cutOff ? `-- Read the database as of ${printable(tracking.cutOff)}: with a query as of that moment, a copy that stands still, or while nothing is written.\n` : ""}SELECT CHECK_ID, PART, RESULT FROM (
${checks.map((c) => `-- ${c.kind}: ${printable(what(c))}\n${select(c, which, mapping, sql)}`).join("\nUNION ALL\n")}
UNION ALL
SELECT '${END}' AS CHECK_ID, '' AS PART, ${quoteText(writeTracking(mapping.sha, group.name, which, tracking))} AS RESULT${sql.noTable}
) MEASURED
ORDER BY CASE WHEN CHECK_ID = '${END}' THEN 1 ELSE 0 END, CHECK_ID, PART;
`;
}
