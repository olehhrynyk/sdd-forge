#!/usr/bin/env bun
/**
 * Keeps the official ODCS and ODPS schemas in `schemas/official/` exactly as published.
 *
 *   bun scripts/sync-standards.ts            verify the checksums (offline)
 *   bun scripts/sync-standards.ts --upgrade  take the newest published version of each file
 *
 * Bitol updates the schema of a released version in place, so an upgrade can change what is valid.
 * Read the diff before you commit it. A new version of a standard needs a new entry in SOURCES.json
 * and in `src/data-product/standards.ts`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

interface Source {
  file: string;
  repo: string;
  path: string;
  commit: string;
  sha256: string;
}

export const OFFICIAL_SCHEMAS_DIR = path.resolve(import.meta.dir, "../schemas/official");

const sha256 = (content: string | Uint8Array) => crypto.createHash("sha256").update(content).digest("hex");
const sourcesPath = path.join(OFFICIAL_SCHEMAS_DIR, "SOURCES.json");
const readSources = (): Source[] => JSON.parse(fs.readFileSync(sourcesPath, "utf8")).sources;

/** Files that are missing or were changed by hand. */
export function verifyOfficialSchemas(): string[] {
  return readSources().flatMap(({ file, sha256: expected }) => {
    const full = path.join(OFFICIAL_SCHEMAS_DIR, file);
    if (!fs.existsSync(full)) return [`${file} is missing`];
    return sha256(fs.readFileSync(full)) === expected ? [] : [`${file} differs from the published schema`];
  });
}

async function get(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

async function upgrade(): Promise<void> {
  const data = JSON.parse(fs.readFileSync(sourcesPath, "utf8")) as { sources: Source[] };
  for (const source of data.sources) {
    const commits = (await (await get(`https://api.github.com/repos/${source.repo}/commits?per_page=1&path=${source.path}`)).json()) as Array<{ sha: string }>;
    const commit = commits[0]?.sha;
    if (!commit) throw new Error(`${source.repo} has no ${source.path}`);
    const content = new Uint8Array(await (await get(`https://raw.githubusercontent.com/${source.repo}/${commit}/${source.path}`)).arrayBuffer());
    const changed = sha256(content) !== source.sha256;
    fs.writeFileSync(path.join(OFFICIAL_SCHEMAS_DIR, source.file), content);
    if (changed) Object.assign(source, { commit, sha256: sha256(content) });
    console.log(`${changed ? "UPDATED" : "same   "} ${source.file}`);
  }
  fs.writeFileSync(sourcesPath, `${JSON.stringify(data, null, 2)}\n`);
}

if (import.meta.main) {
  if (process.argv.includes("--upgrade")) await upgrade();
  const problems = verifyOfficialSchemas();
  for (const problem of problems) console.error(`FAIL: ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(`PASS: ${readSources().length} official schemas are as published.`);
}
