/** Reads one side from a SQLite file. It only reads, and sees the file as of one moment for the whole run. */
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import type { Value } from "./changes.ts";
import { dateLength, NO_VALUE, sideOf, type Check, type SideOfTable } from "./checks.ts";
import { checkPlainFile } from "./files.ts";
import type { KeyType, Mapping } from "./mapping.ts";
import { quoteName } from "./names.ts";
import type { Row } from "./rows.ts";
import { brokenRows, where } from "./sql.ts";

export interface SqliteColumn {
  name: string;
  /** As it was declared. SQLite lets a column hold anything. */
  type: string;
}

type Numbers = Record<string, string>;

/** Sums of floats depend on the order of the rows in their last digits. */
const writeNumber = (v: Value): string => (v === null ? "" : typeof v === "number" ? String(Number(v.toPrecision(12))) : String(v));

const asKeyText = (value: Value, type: KeyType): string | null => {
  if (value === null) return null;
  const text = value instanceof Uint8Array ? Buffer.from(value).toString("hex") : typeof value === "number" && Number.isInteger(value) ? String(BigInt(value)) : String(value);
  if (type === "char") return text.replace(/ +$/, "");
  return type === "date" ? text.slice(0, 10) : type === "timestamp" ? text.slice(0, 19).replace("T", " ") : text;
};

export class SqliteFile {
  private readonly db: Database;
  readonly realPath: string;

  constructor(file: string, private readonly which: "source" | "target", private readonly mapping: Mapping, workspace?: string) {
    const stats = checkPlainFile(file, workspace);
    if (!stats) throw new Error(`The ${which} '${file}' does not exist.`);
    for (const suffix of ["-wal", "-journal", "-shm"]) checkPlainFile(`${file}${suffix}`, workspace);
    this.realPath = fs.realpathSync(file);
    // Without `safeIntegers`, large ids would be rounded and look the same.
    this.db = new Database(file, { readonly: true, safeIntegers: true });
    this.db.exec("PRAGMA query_only = ON");
    this.db.exec("BEGIN");
  }

  close(): void {
    this.db.close();
  }

  objects(): string[] {
    return (this.db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name").all() as Array<{ name: string }>).map((o) => o.name);
  }

  /** Undefined when there is no such table or view. */
  columns(name: string[]): SqliteColumn[] | undefined {
    const schema = name.length > 1 ? `${quoteName(name.slice(0, -1))}.` : "";
    const columns = this.db.query(`PRAGMA ${schema}table_xinfo(${quoteName(name.slice(-1))})`).all() as Array<{ name: string; type: string; hidden: bigint }>;
    return columns.length > 0 ? columns.filter((c) => c.hidden !== 1n).map((c) => ({ name: c.name, type: c.type })) : undefined;
  }

  *rows(side: SideOfTable, columns: string[]): Generator<Row> {
    const list = columns.map((c, i) => `${quoteName([c])} AS c${i}`).join(", ");
    for (const row of this.db.query(`SELECT ${list} FROM ${quoteName(side.name)}${where(side.onlyRows)}`).iterate()) yield Object.values(row as Record<string, Value>);
  }

  /** For each column how many values there are, their sum, and the smallest and largest. */
  columnTotals(side: SideOfTable, columns: string[]): Numbers[] {
    const numbers = (c: string) => `SUM(CASE WHEN typeof(${c}) IN ('integer', 'real') THEN ${c} END)`;
    return columns.map((name) => {
      const c = quoteName([name]);
      const [values, sum, min, max] = Object.values(this.db.query(`SELECT COUNT(${c}) AS a, ${numbers(c)} AS b, MIN(${c}) AS c, MAX(${c}) AS d FROM ${quoteName(side.name)}${where(side.onlyRows)}`).get() as Record<string, Value>) as [Value, Value, Value, Value];
      return { "number of values": writeNumber(values), sum: writeNumber(sum), "smallest value": writeNumber(min), "largest value": writeNumber(max) };
    });
  }

  measure(check: Check): Map<string, Numbers> {
    if (check.kind === "counts") return this.countKeys(check.table);
    let sql: string;
    let names: string[];
    if (check.kind === "figure") {
      [sql, names] = [`SELECT PART AS part, RESULT AS a FROM (\n${this.which === "source" ? check.figure.sourceSql : check.figure.targetSql}\n)`, ["value"]];
    } else if (check.kind === "relation") {
      const end = ({ table, column }: { table: Parameters<typeof sideOf>[0]; column: string }) => {
        const side = sideOf(table, this.which, this.mapping);
        return { table: quoteName(side.name), column: quoteName([side.column(column)]), only: side.onlyRows };
      };
      [sql, names] = [`SELECT '' AS part, COUNT(*) AS a${brokenRows(end(check.relation.child), end(check.relation.parent))}`, ["broken"]];
    } else {
      const side = sideOf(check.table, this.which, this.mapping);
      const column = (c: string) => quoteName([side.column(c)]);
      if (check.kind === "left-out") [sql, names] = [`SELECT '' AS part, COUNT(*) AS a FROM ${quoteName(side.name)}`, ["rows"]];
      else {
        const { by, size, sum } = check.total;
        const part = size ? `substr(${column(by)}, 1, ${dateLength(size)})` : column(by);
        const sums = sum.map((s, i) => `, SUM(${column(s)}) AS s${i}`).join("");
        [sql, names] = [`SELECT ${part} AS part, COUNT(*) AS a${sums} FROM ${quoteName(side.name)}${where(side.onlyRows)} GROUP BY ${part}`, ["rows", ...sum.map((_, i) => `sum${i + 1}`)]];
      }
    }
    const parts = new Map<string, Numbers>();
    for (const row of this.db.query(sql).iterate()) {
      const [part, ...numbers] = Object.values(row as Record<string, Value>);
      const name = asKeyText(part ?? null, "text") ?? NO_VALUE;
      if (parts.has(name)) throw new Error("two lines have the same PART.");
      parts.set(name, Object.fromEntries(names.map((n, i) => [n, writeNumber(numbers[i]!)])));
    }
    return parts;
  }

  /** The same checksum as in `sql.ts`. SQLite has no MD5, so it is calculated here. */
  private countKeys(table: Extract<Check, { kind: "counts" }>["table"]): Map<string, Numbers> {
    const side = sideOf(table, this.which, this.mapping);
    const parts = new Map<string, { rows: bigint; keys: bigint }>();
    if (!table.slices) parts.set("", { rows: 0n, keys: 0n });
    const columns = [...table.key.map((k) => k.column), ...(table.slices ? [table.slices.by] : [])].map(side.column);
    // A table without key and slices still has rows to count.
    const rows = columns.length > 0 ? this.rows(side, columns) : (this.db.query(`SELECT 1 AS a FROM ${quoteName(side.name)}${where(side.onlyRows)}`).iterate() as Iterable<unknown>);
    for (const raw of rows) {
      const row = columns.length > 0 ? (raw as Row) : [];
      const slice = table.slices ? (asKeyText(row.at(-1)!, "text")?.slice(0, dateLength(table.slices.size)) ?? NO_VALUE) : "";
      const text = table.key.map((k, i) => asKeyText(row[i]!, k.type)).map((t) => (t === null ? "N" : `V${[...t].length}:${t}`)).join("|");
      const sum = parts.get(slice) ?? { rows: 0n, keys: 0n };
      sum.rows++;
      if (table.key.length > 0) sum.keys += BigInt(`0x${crypto.createHash("md5").update(text).digest("hex").slice(0, 12)}`);
      parts.set(slice, sum);
    }
    return new Map([...parts].map(([part, { rows: n, keys }]) => [part, { rows: String(n), ...(table.key.length > 0 ? { keys: String(keys) } : {}) }]));
  }
}
