import { runCommand } from "./run-command.ts";

/** In UTC and in the C locale, because the text is compared with what another program wrote down, whose own settings may differ. */
export function getProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") return null;
  try {
    const proc = runCommand(["ps", "-o", "lstart=", "-p", String(pid)], { timeout: 2_000, env: { ...process.env, TZ: "UTC", LC_ALL: "C" } });
    return (proc.exitCode === 0 && proc.stdout.toString().trim()) || null;
  } catch {
    return null; // Small Linux images have no `ps`
  }
}

/** The same moment as versions before the UTC start times wrote it down, so that an upgrade does not take over what still runs. */
function startTimeInOwnZone(utc: string): string | null {
  const [, day, date, year, time] = new Date(`${utc} UTC`).toString().match(/^(\w+ \w+) (\d+) (\d+) ([\d:]+)/) ?? [];
  return time ? `${day} ${String(Number(date)).padStart(2, " ")} ${time} ${year}` : null;
}

/** `reused`: the number now belongs to another process. */
function processState(pid: number, expectedStartTime?: string | null): "alive" | "gone" | "reused" {
  if (!Number.isInteger(pid) || pid <= 0) return "gone";
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EPERM") return "gone";
  }
  if (expectedStartTime) {
    const actual = getProcessStartTime(pid);
    if (actual && actual !== expectedStartTime && startTimeInOwnZone(actual) !== expectedStartTime) return "reused";
  }
  return "alive";
}

export function isProcessAliveWithIdentity(pid: number, expectedStartTime?: string | null): boolean {
  return processState(pid, expectedStartTime) === "alive";
}

/**
 * Checks whether EITHER the process leader (with start-time identity) OR ANY surviving descendant
 * in its detached POSIX process group (`-pid`) is still alive (Finding #14).
 */
export function isProcessGroupAlive(pid: number, expectedStartTime?: string | null): boolean {
  const leader = processState(pid, expectedStartTime);
  if (leader === "alive") return true;
  // A number is not given out again while a group still has it, so whatever has this group now is not ours
  if (leader === "reused") return false;
  if (process.platform !== "win32" && Number.isInteger(pid) && pid > 1) {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EPERM") return true;
    }
  }
  return false;
}
