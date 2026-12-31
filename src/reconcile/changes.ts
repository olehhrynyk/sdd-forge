/**
 * Says how a value changed, without the value: "moved by +1 h", "NULL instead of 0". A report with these
 * can be read by an agent or passed on, and equal causes end up in one group.
 */
import { abs, align, readDecimal, type Decimal } from "./numbers.ts";

/** What a database returns for a cell. */
export type Value = null | bigint | number | string | Uint8Array;

/** Kinds that say only that something is different. Approving one would hide every other error in the column. */
const CATCH_ALL = { "null-to-value": "a value instead of NULL", "value-to-null": "NULL instead of a value", number: "another number", date: "another date or time", text: "another text", bytes: "other bytes", value: "another kind of value" };
const KINDS: Record<string, string> = {
  ...CATCH_ALL,
  "null-to-zero": "0 instead of NULL",
  "null-to-empty": "an empty text instead of NULL",
  "zero-to-null": "NULL instead of 0",
  "empty-to-null": "NULL instead of an empty text",
  type: "the same value, stored as another type",
  sign: "plus and minus exchanged",
  "time-lost": "the time of day is gone",
  "fraction-lost": "parts of a second are gone",
  "date-format": "the same moment, written in another way",
  spaces: "spaces at the start or end",
  case: "upper and lower case",
  "unicode-form": "the same letters, encoded in another way",
  "characters-lost": "letters replaced by a question mark",
  encoding: "UTF-8 read as Latin-1",
};
const COUNTED: Array<[RegExp, (n: string) => string]> = [
  [/^moved([+-]\d+(?:d|h|h\d+m|m))$/, (n) => `moved by ${n.replace("h", "h ").replace(/(\d)([dhm])/g, "$1 $2").trim()}`],
  [/^rounded-(\d+)$/, (n) => `rounded to ${n} decimals`],
  [/^truncated-(\d+)$/, (n) => `cut off after ${n} decimals`],
  [/^times-(10+)$/, (n) => `multiplied by ${n}`],
  [/^divided-by-(10+)$/, (n) => `divided by ${n}`],
  [/^cut-(\d+)$/, (n) => `cut off after ${n} characters`],
];

export function explainChange(kind: string): string {
  if (Object.hasOwn(KINDS, kind)) return KINDS[kind]!;
  for (const [pattern, text] of COUNTED) {
    const match = pattern.exec(kind);
    if (match) return text(match[1]!);
  }
  return kind;
}

export const canBeApproved = (kind: string): boolean => !Object.hasOwn(CATCH_ALL, kind) && (Object.hasOwn(KINDS, kind) || COUNTED.some(([pattern]) => pattern.test(kind)));

/** Equal for equal values only. 100 and 100.0 are equal, 1 and '1' are not. */
export function canonical(value: Value): string {
  if (value === null) return "0";
  if (typeof value === "string") return `s${value}`;
  if (typeof value === "bigint") return `n${value}`;
  if (typeof value === "number") return `n${Number.isInteger(value) ? BigInt(value) : value}`;
  return `b${Buffer.from(value).toString("hex")}`;
}

const isNumeric = (v: Value): v is bigint | number => typeof v === "bigint" || typeof v === "number";
const decimalOf = (v: Value): Decimal | undefined => (isNumeric(v) || typeof v === "string" ? readDecimal(String(v)) : undefined);

function numberKinds(a: Decimal, b: Decimal): string[] {
  const both = align(a, b);
  if (both.a === -both.b) return ["sign"];
  const kinds: string[] = [];
  for (let zeros = 1; zeros <= 6; zeros++) {
    const factor = 10n ** BigInt(zeros);
    if (both.a * factor === both.b) kinds.push(`times-${factor}`);
    if (both.b * factor === both.a) kinds.push(`divided-by-${factor}`);
  }
  // 1.204 becomes 1.2 when rounded to one or to two decimals, so both are possible.
  for (let decimals = b.scale; decimals < a.scale; decimals++) {
    const unit = 10n ** BigInt(both.scale - decimals);
    if (2n * abs(both.a - both.b) <= unit) kinds.push(`rounded-${decimals}`);
    if ((both.a / unit) * unit === both.b) kinds.push(`truncated-${decimals}`);
  }
  return [...kinds, "number"];
}

const SECOND = 1_000_000_000n;
const MINUTE = 60n * SECOND;
const HOUR = 60n * MINUTE;
const DAY = 24n * HOUR;

/** Nanoseconds since 1970. Without a time zone, the text is read as UTC. */
function readTime(text: string): bigint | undefined {
  const match = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?)?\s*(?:Z|([+-])(\d\d):?(\d\d)?)?$/.exec(text);
  if (!match) return undefined;
  const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "", sign, zoneHour = "0", zoneMinute = "0"] = match;
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  if (Number.isNaN(ms)) return undefined;
  const zone = BigInt(zoneHour) * HOUR + BigInt(zoneMinute) * MINUTE;
  return BigInt(ms) * 1_000_000n + BigInt(fraction.padEnd(9, "0")) - (sign === "-" ? -zone : zone);
}

function timeKinds(a: bigint, b: bigint): string[] {
  const moved = b - a;
  if (moved === 0n) return ["date-format"];
  const kinds: string[] = [];
  const startOf = (time: bigint, unit: bigint) => time - (((time % unit) + unit) % unit);
  if (startOf(a, SECOND) === b || startOf(a, SECOND / 1000n) === b || startOf(a, SECOND / 1_000_000n) === b) kinds.push("fraction-lost");
  else if (startOf(a, DAY) === b) kinds.push("time-lost");
  const size = abs(moved);
  const sign = moved < 0n ? "-" : "+";
  if (size % DAY === 0n && size <= 7n * DAY) kinds.push(`moved${sign}${size / DAY}d`);
  // Time zones differ by quarters of an hour, and by 26 hours at most.
  else if (size % (15n * MINUTE) === 0n && size <= 26n * HOUR) {
    const minutes = (size % HOUR) / MINUTE;
    kinds.push(`moved${sign}${size < HOUR ? "" : `${size / HOUR}h`}${minutes === 0n ? "" : `${minutes}m`}`);
  }
  return [...kinds, "date"];
}

function textKinds(a: string, b: string): string[] {
  const kinds: string[] = [];
  if (a.trim() === b.trim()) kinds.push("spaces");
  if (a.toLowerCase() === b.toLowerCase()) kinds.push("case");
  if (a.normalize() === b.normalize()) kinds.push("unicode-form");
  if (b !== "" && a.startsWith(b)) kinds.push(`cut-${[...b].length}`);
  if (Buffer.from(a, "utf8").toString("latin1") === b) kinds.push("encoding");
  const [before, after] = [[...a], [...b]];
  if (before.length === after.length && before.every((c, i) => c === after[i] || (c > "\u007f" && ["?", "\u00bf", "\ufffd"].includes(after[i]!)))) kinds.push("characters-lost");
  return [...kinds, "text"];
}

/** The same for cells that came as text, such as from reladiff. Only the type of the column says whether `1.50` is a number. */
export function kindsOfCellChange(a: string | null, b: string | null, isNumber: boolean): string[] {
  if (!isNumber) return kindsOfChange(a, b);
  const [x, y] = [a, b].map((text) => (text === null ? undefined : readDecimal(text)));
  if (a !== null && b !== null) return x && y ? numberKinds(x, y) : ["value"];
  const size = (d: Decimal | undefined): Value => (d === undefined ? null : d.digits === 0n ? 0n : 1n);
  return kindsOfChange(size(x), size(y));
}

/**
 * Every kind that fits, the most telling one first. 01:00 that became 00:00 lost its time, or was moved by an
 * hour. Only the other rows of the column can tell.
 */
export function kindsOfChange(a: Value, b: Value): string[] {
  const zero = (v: Value) => isNumeric(v) && Number(v) === 0;
  if (a === null) return zero(b) ? ["null-to-zero"] : b === "" ? ["null-to-empty"] : ["null-to-value"];
  if (b === null) return zero(a) ? ["zero-to-null"] : a === "" ? ["empty-to-null"] : ["value-to-null"];
  const [x, y] = [decimalOf(a), decimalOf(b)];
  if (isNumeric(a) && isNumeric(b)) return x && y ? numberKinds(x, y) : ["number"];
  if (isNumeric(a) || isNumeric(b)) return x && y && x.digits === y.digits && x.scale === y.scale ? ["type"] : ["value"];
  if (typeof a === "string" && typeof b === "string") {
    const [from, to] = [readTime(a), readTime(b)];
    return from !== undefined && to !== undefined ? timeKinds(from, to) : textKinds(a, b);
  }
  return a instanceof Uint8Array && b instanceof Uint8Array ? ["bytes"] : ["value"];
}
