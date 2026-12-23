import path from "node:path";
import { normalizeSafeRepoRelPath } from "../goal/spec.ts";
import { RunError } from "./problems.ts";

/** Lockfiles by their name in small letters, with the ecosystem they belong to. */
export const LOCKFILES: ReadonlyMap<string, string> = new Map([
  ...["package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml"].map((name) => [name, "npm"] as const),
  ["poetry.lock", "pip"], ["uv.lock", "pip"], ["pipfile.lock", "pip"],
  ["cargo.lock", "cargo"], ["go.sum", "go"], ["gemfile.lock", "gem"],
]);

/**
 * The lockfiles a person reviewed, as `[path from the top of the repository, SHA-256 of the content]`. Throws unless every
 * entry is a lockfile inside the repository with a complete hash, and no file has two different ones.
 */
export function readLockfileHashes(entries: Iterable<readonly [string, unknown]>): Record<string, string> {
  const hashes = new Map<string, string>();
  for (const [rawPath, rawHash] of entries) {
    const file = normalizeSafeRepoRelPath(rawPath, "lockfile");
    if (/[\u0000-\u001f\u007f]/.test(file) || !LOCKFILES.has(path.posix.basename(file).toLowerCase())) {
      throw new RunError("settings", `${JSON.stringify(file)} is not a lockfile that is known here. Known: ${[...LOCKFILES.keys()].join(", ")}.`);
    }
    const hash = typeof rawHash === "string" ? rawHash.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new RunError("settings", `The SHA-256 of '${file}' must have exactly 64 hexadecimal digits, not '${String(rawHash)}'.`);
    if ((hashes.get(file) ?? hash) !== hash) throw new RunError("settings", `'${file}' has two different hashes.`);
    hashes.set(file, hash);
  }
  return Object.fromEntries(hashes);
}
