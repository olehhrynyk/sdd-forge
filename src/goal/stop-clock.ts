import fs from "node:fs";
import path from "node:path";
import { assertSafeGlobalStateDir, locateGlobalStateDir } from "../factory/concurrency.ts";
import { RunError } from "../factory/problems.ts";

/**
 * How an operator ends a run without killing it: at a time (`--stop-at 07:00`), or with a file `STOP` in the goal's state
 * folder. Both are looked at before a group or a repair begins. What runs already ends as it would, so nothing is lost.
 * A file `STOP` in the global state folder stops every goal of this computer that nobody watches, also before its next call.
 */

export const STOP_FILE = "STOP";
/** Only says where it would be. */
export const globalStopFile = (): string => path.join(locateGlobalStateDir(), STOP_FILE);

/** Thrown instead of starting a paid call when the operator has stopped all goals that nobody watches. */
export class GlobalStopReached extends RunError {
  constructor(reason: string) {
    super("run-interrupted", reason);
  }
}

/**
 * Why no goal that nobody watches may go on. Null: it may. Whatever has the name counts, a broken symlink too, and so does a
 * folder that cannot be looked at or trusted: nobody can say then that the operator did not stop it.
 */
export function globalStopReason(file: string = globalStopFile()): string | null {
  try {
    assertSafeGlobalStateDir("the global STOP file");
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    return `Paused by the operator: the file ${file} is there, so no goal that runs unattended begins or pays for anything.`;
  } catch (err) {
    return `Stopped, because nobody can tell whether the operator has stopped all unattended goals with ${file}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

const STOP_AT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const isStopAt = (raw: string): boolean => STOP_AT_RE.test(raw);

/** The next time that it is so late, by the clock of this computer: `07:00` at 23:00 is tomorrow morning. */
export function nextStopTime(stopAt: string, from: Date): Date {
  const [, hours, minutes] = STOP_AT_RE.exec(stopAt) ?? [];
  if (!hours) throw new RunError("settings", `The time to stop must be HH:MM, from 00:00 to 23:59, not '${stopAt}'.`);
  const at = new Date(from.getFullYear(), from.getMonth(), from.getDate(), Number(hours), Number(minutes));
  return at > from ? at : new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1, Number(hours), Number(minutes));
}

export interface StopClock {
  /** Null without `--stop-at`. */
  stopTime: Date | null;
  /** Why nothing new may begin, and how to go on. Null: go on. */
  reason: () => string | null;
}

export function stopClock(opts: { stateDir: string; goalId: string; stopAt?: string; now: () => Date; /** Given for a goal that nobody watches. */ globalStopFile?: string }): StopClock {
  const { stateDir, goalId, stopAt, now, globalStopFile } = opts;
  const stopTime = stopAt === undefined ? null : nextStopTime(stopAt, now());
  const file = path.join(stateDir, STOP_FILE);
  const resume = `sdd goal resume ${goalId}`;
  return {
    stopTime,
    reason: () => {
      const forAll = globalStopFile === undefined ? null : globalStopReason(globalStopFile);
      if (forAll) return `${forAll} What was finished is saved. Remove the file and go on with: ${resume}`;
      if (fs.lstatSync(file, { throwIfNoEntry: false })) return `Paused by the operator: the file ${file} is there, so no group and no repair begins. What was finished is saved. Remove the file and go on with: ${resume}`;
      if (stopTime && now() >= stopTime) return `Paused by the operator: it is past ${stopAt} (--stop-at), so no group and no repair begins. What was finished is saved. Go on with: ${resume}`;
      return null;
    },
  };
}
