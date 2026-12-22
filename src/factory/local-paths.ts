import fs from "node:fs";
import os from "node:os";
import type { WorkerResult } from "./types.ts";

function spellings(dir: string): string[] {
  try {
    return [dir, fs.realpathSync(dir)]; // On macOS /var is a link to /private/var, and agents use either
  } catch {
    return [dir];
  }
}

/**
 * Agents like to name files with their full path. Their answers end up in audit trails, reports and pull requests, where
 * the folders of this machine (and the user's name in them) mean nothing: paths become relative to the project.
 */
export function withoutLocalPaths(result: WorkerResult, projectDirs: string[]): WorkerResult {
  const dirs = [...new Set(projectDirs.flatMap(spellings))].sort((a, b) => b.length - a.length);
  const homes = spellings(os.homedir());
  const clean = <T extends string | undefined>(text: T): T => {
    if (!text) return text;
    let out: string = text;
    for (const dir of dirs) {
      out = out.replaceAll(`${dir}/`, "");
      out = out.replace(new RegExp(`${RegExp.escape(dir)}(?![\\w-]|\\.\\w)`, "g"), "."); // The folder itself, not one that starts the same
    }
    for (const home of homes) out = out.replaceAll(`${home}/`, "~/");
    return out as T;
  };
  return {
    ...result,
    summary: clean(result.summary),
    error: clean(result.error),
    ...(result.issues ? { issues: result.issues.map((i) => ({ ...i, description: clean(i.description), evidence: clean(i.evidence) })) } : {}),
  };
}
