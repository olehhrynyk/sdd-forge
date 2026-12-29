/** Reads what a database client saved. People choose the client, so the separator and lines before the header differ. */

/** `closed` is false when the text ends inside a quoted cell, so a part of it is missing. */
function readCsv(text: string, separator: string): { rows: string[][]; closed: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    if (row.length > 1 || row[0]!.trim() !== "") rows.push(row);
    [row, cell] = [[], ""];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"' && cell.trim() === "") [quoted, cell] = [true, ""];
    else if (c === separator) {
      row.push(cell);
      cell = "";
    } else if (c === "\n") endRow();
    else if (c !== "\r") cell += c;
  }
  const closed = !quoted;
  endRow();
  return { rows, closed };
}

export interface Csv {
  /** The cells below the header, in the order of the columns that were asked for. */
  rows: string[][];
  /** Rows with another number of cells than the header, counted from 1. */
  uneven: number[];
  closed: boolean;
}

/** Undefined when no line has all of these columns. */
export function readColumns(content: string, columns: readonly string[]): Csv | undefined {
  const text = content.replace(/^﻿/, "");
  const is = (cell: string, column: string) => cell.trim().toUpperCase() === column;
  for (const separator of [",", ";", "\t", "|"]) {
    const { rows: all, closed } = readCsv(text, separator);
    // Some clients print a line or two before the header.
    const at = all.findIndex((r) => columns.every((c) => r.some((cell) => is(cell, c))));
    if (at === -1) continue;
    const header = all[at]!;
    const order = columns.map((c) => header.findIndex((cell) => is(cell, c)));
    const rows = all.slice(at + 1);
    return { rows: rows.map((r) => order.map((i) => r[i] ?? "")), uneven: rows.flatMap((r, i) => (r.length === header.length ? [] : [i + 1])), closed };
  }
  return undefined;
}

export interface CsvRecords {
  /** Each row by the names of the header in upper case. */
  rows: Array<Record<string, string>>;
  uneven: number[];
  closed: boolean;
}

/** For files whose columns differ between versions: the header has one name of each list. */
export function readRecords(content: string, required: string[][]): CsvRecords | undefined {
  const text = content.replace(/^\uFEFF/, "");
  for (const separator of [",", ";", "\t", "|"]) {
    const { rows: all, closed } = readCsv(text, separator);
    const names = (row: string[]) => row.map((c) => c.trim().toUpperCase());
    const at = all.findIndex((r) => required.every((some) => names(r).some((n) => some.includes(n))));
    if (at === -1) continue;
    const header = names(all[at]!);
    const rows = all.slice(at + 1);
    return { rows: rows.map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()]))), uneven: rows.flatMap((r, i) => (r.length === header.length ? [] : [i + 1])), closed };
  }
  return undefined;
}
