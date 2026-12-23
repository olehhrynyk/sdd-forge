/** Reads the CSV files that came back from the queries of `sql.ts`. */
import { checksOf, type Measured } from "./checks.ts";
import type { Group, Mapping } from "./mapping.ts";
import { END } from "./sql.ts";

export class ResultError extends Error {}

const COLUMNS = ["CHECK_ID", "PART", "RESULT"];

function readCsv(text: string, separator: string): string[][] {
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
  endRow();
  return rows;
}

/** `what` names the file in messages. */
export function readResult(content: string, mapping: Mapping, group: Group, what: string): Measured {
  const text = content.replace(/^\uFEFF/, "");
  let rows: string[][] = [];
  let order: number[] = [];
  for (const separator of [",", ";", "\t", "|"]) {
    const all = readCsv(text, separator);
    // Some clients print a line or two before the header.
    const header = all.findIndex((r) => COLUMNS.every((c) => r.some((cell) => cell.trim().toUpperCase() === c)));
    if (header === -1) continue;
    order = COLUMNS.map((c) => all[header]!.findIndex((cell) => cell.trim().toUpperCase() === c));
    rows = all.slice(header + 1);
    break;
  }
  if (order.length === 0) throw new ResultError(`${what} has no header with ${COLUMNS.join(", ")}. Save the result as CSV with its header.`);

  const measured: Measured = new Map(checksOf(group).map((c) => [c.id, new Map()]));
  for (const [i, row] of rows.entries()) {
    const [id, part, result] = order.map((i) => row[i] ?? "") as [string, string, string];
    if (id.trim() === END) {
      if (result.trim() !== mapping.sha) throw new ResultError(`${what} was made with another version of the mapping. Write the queries again and run them.`);
      return measured;
    }
    const parts = measured.get(id.trim());
    const numbers = result.split(";").map((pair) => /^\s*(\w+)=(.*)$/.exec(pair));
    if (!parts || numbers.some((n) => !n)) throw new ResultError(`${what} has a line that does not come from our query: number ${i + 1} after the header.`);
    if (parts.has(part)) throw new ResultError(`${what} has a line twice. Is it the result of one run?`);
    parts.set(part, Object.fromEntries(numbers.map((n) => [n![1]!, n![2]!.trim()])));
  }
  throw new ResultError(`${what} is not complete: the last line is missing. Many clients show only the first lines, so export all of them.`);
}
