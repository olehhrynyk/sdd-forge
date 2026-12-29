/** Moments, durations and calendar slices as the mapping, the queries and the record of runs write them. */
import type { SliceSize } from "./mapping.ts";

/** Whether the calendar has this day: 2026-02-30 looks like a date and is none. */
const isDay = (year: string, month: string, day: string): boolean => Number(day) >= 1 && Number(day) <= new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();

const SLICES: Record<SliceSize, RegExp> = { year: /^\d{4}$/, month: /^\d{4}-(?:0[1-9]|1[0-2])$/, day: /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/ };

/** `2027`, `2027-01` or `2027-01-31`. Anything else in the place of a slice can be a value of the data. */
export function isCalendarSlice(text: string, size?: SliceSize): boolean {
  if (!size) return (Object.keys(SLICES) as SliceSize[]).some((s) => isCalendarSlice(text, s));
  const match = SLICES[size].exec(text);
  return !!match && (size !== "day" || isDay(match[1]!, match[2]!, match[3]!));
}

/**
 * A moment as a number, or undefined. It needs a time zone, because runs on different computers are compared,
 * and has milliseconds at most, because more would be lost when two moments are compared.
 */
export function readMoment(text: string): number | undefined {
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(text);
  if (!match || !isDay(match[1]!, match[2]!, match[3]!)) return undefined;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
}

export const MOMENT_HELP = "a moment with its time zone, and milliseconds at most, such as 2027-01-31T10:00:00Z";

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** `90m`, `4h`, `7d` or `2w` in milliseconds. `units` are the letters that are allowed. */
export function readDuration(text: string, units = "mhdw"): number | undefined {
  const match = /^([1-9]\d*)([mhdw])$/.exec(text);
  if (!match || !units.includes(match[2]!)) return undefined;
  const ms = Number(match[1]) * UNITS[match[2]!]!;
  return Number.isSafeInteger(ms) ? ms : undefined;
}

export function showDuration(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 100) / 10)} s`;
  const minutes = Math.round(ms / 60_000);
  const parts = [[Math.floor(minutes / 1440), "d"], [Math.floor((minutes % 1440) / 60), "h"], [minutes % 60, "min"]] as const;
  return parts.filter(([n]) => n > 0).map(([n, unit]) => `${n} ${unit}`).join(" ");
}
