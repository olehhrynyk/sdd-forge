/** Reads the CSV files that came back from the queries of `sql.ts`. */
import { checksOf, type Measured } from "./checks.ts";
import { readColumns } from "./csv.ts";
import type { Group, Mapping } from "./mapping.ts";
import { readMoment } from "./moments.ts";
import { DONE, DONE_RESULT, END, readTracking, type Tracking } from "./sql.ts";

export class ResultError extends Error {}

const COLUMNS = ["CHECK_ID", "PART", "RESULT"];

/** What the last line has to say. Without a run and a cut-off, the plain result of `reconcile sql` is expected. */
export interface ExpectedResult extends Tracking {
  side: "source" | "target";
}

/** The last line says which query made the file. An older file with the same name looks the same otherwise. */
function checkOrigin(text: string, mapping: Mapping, group: Group, what: string, expected: ExpectedResult | undefined): void {
  const origin = readTracking(text);
  const refuse = (problem: string): never => {
    throw new ResultError(`${what} ${problem}`);
  };
  if (origin.sha !== mapping.sha) refuse("was made with another version of the mapping. Write the queries again and run them.");
  if (!origin.tracked) {
    if (expected?.run || expected?.cutOff) refuse("does not say which run or cut-off it belongs to. Write the queries with the same --run and --cut-off, and run them again.");
    return;
  }
  if (origin.group !== group.name) refuse(`is the result of another group, not of ${group.name}.`);
  if (expected && origin.side !== expected.side) refuse(`is the result of the other side, not of the ${expected.side}.`);
  if (origin.run !== expected?.run) refuse(origin.run ? `belongs to the run ${origin.run}${expected?.run ? `, not to ${expected.run}` : `. Say so with --run ${origin.run}`}.` : `belongs to no run, and not to ${expected?.run}.`);
  const moment = (cutOff: string | undefined) => (cutOff === undefined ? undefined : readMoment(cutOff));
  if (moment(origin.cutOff) !== moment(expected?.cutOff)) refuse(origin.cutOff ? `was read as of ${origin.cutOff}${expected?.cutOff ? `, not as of ${expected.cutOff}` : `. Say so with --cut-off ${origin.cutOff}`}.` : `names no cut-off, and not ${expected?.cutOff}.`);
}

/**
 * `what` names the file in messages. A check is in the result only when the file shows that it ran: with its own line for that, or
 * in a file of older queries, which have none, with at least one measurement. Whoever compares takes a missing one for not compared.
 */
export function readResult(content: string, mapping: Mapping, group: Group, what: string, expected?: ExpectedResult): Measured {
  const csv = readColumns(content, COLUMNS);
  if (!csv) throw new ResultError(`${what} has no header with ${COLUMNS.join(", ")}. Save the result as CSV with its header.`);

  const measured: Measured = new Map(checksOf(group).map((c) => [c.id, new Map()]));
  const done = new Set<string>();
  for (const [i, row] of csv.rows.entries()) {
    const [id, part, result] = row as [string, string, string];
    if (id.trim() === END) {
      checkOrigin(result.trim(), mapping, group, what, expected);
      if (i !== csv.rows.length - 1) {
        throw new ResultError(`${what} has extra rows after '${END}' (line ${i + 2}). Save one result per file.`);
      }
      for (const [check, parts] of measured) if (done.size > 0 ? !done.has(check) : parts.size === 0) measured.delete(check);
      return measured;
    }
    const parts = measured.get(id.trim());
    const numbers = result.split(";").map((pair) => /^\s*(\w+)=(.*)$/.exec(pair));
    if (!parts || numbers.some((n) => !n)) throw new ResultError(`${what} has a line that does not come from our query: number ${i + 1} after the header.`);
    // A group of the data can have the same name, and then it has numbers.
    if (part.trim() === DONE && result.trim() === DONE_RESULT) {
      if (done.has(id.trim())) throw new ResultError(`${what} has a line twice. Is it the result of one run?`);
      done.add(id.trim());
      continue;
    }
    if (parts.has(part)) throw new ResultError(`${what} has a line twice. Is it the result of one run?`);
    const record: Record<string, string> = {};
    for (const match of numbers) {
      const key = match![1]!;
      if (Object.hasOwn(record, key)) throw new ResultError(`${what} has the measurement '${key}' twice on line ${i + 2}.`);
      record[key] = match![2]!.trim();
    }
    parts.set(part, record);
  }
  throw new ResultError(`${what} is not complete: the last line is missing. Many clients show only the first lines, so export all of them.`);
}
