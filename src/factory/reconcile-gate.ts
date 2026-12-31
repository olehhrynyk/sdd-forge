/**
 * Whether the data of a product still matches its source, as `reconcile.yaml` says, before the Factory promotes or merges.
 * The Factory looks itself: what an agent says about it counts for nothing.
 *
 * Without a `reconcile.yaml` nothing here does anything. What comes out has names, counts and states only. It is written into
 * files that agents read and Git keeps. The values go to a folder of the person, outside of every folder an agent works in.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readBytesAt } from "../guardrails.ts";
import { DETAILS_FILE, RECONCILE_FOLDER } from "../reconcile/command.ts";
import { checkPlainFile, ensureSafeOutputDir, InputError, LinkError, readPlainFile, writeSafeOutputFile } from "../reconcile/files.ts";
import { LEDGER_FILE, type LedgerEntry, LedgerError, parseLedger } from "../reconcile/ledger.ts";
import { MAPPING_FILE, type Mapping, MappingError, readMapping } from "../reconcile/mapping.ts";
import { printable } from "../reconcile/names.ts";
import { count, EXIT_CODE, type State, worst } from "../reconcile/report.ts";
import { compareSqlite, type Outcome } from "../reconcile/run.ts";
import { evaluateRuns, readBaselines, type RunStatus } from "../reconcile/status.ts";
import type { SddContext } from "../types.ts";
import { locateGlobalStateDir } from "./concurrency.ts";
import { mainCheckoutOf } from "./worktree.ts";

export interface FactoryReconcileResult {
  /** 0: everything matched. 1: there are differences without a decision. 2: something was not compared, is outdated, or went wrong. */
  exitCode: 0 | 1 | 2;
  state: State | "error";
  /** Null when there is no mapping that can be read. */
  mappingSha: string | null;
  /** Stands for exactly this result. An approval is about one of them. */
  evidenceSha: string;
  /** Null without a record of runs. */
  ledgerSha: string | null;
  summary: string;
  /** What a person has to decide about. Empty when everything matched. */
  openPoints: string[];
}

export interface ReconcileGateOptions {
  /** Where the person started the run. Its record of runs is read when the folder of the change has none, and never written. */
  callerRootDir?: string;
  /** Where the values of the differences go. Has to be outside of both folders. */
  privateOutRoot?: string;
}

const MAX_POINTS = 50;
const sha = (value: unknown): string => crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");

/** A link counts too, also one that leads nowhere: it is refused later, and not taken for a product without a mapping. */
export const hasReconcileMapping = (rootDir: string): boolean => fs.lstatSync(path.join(rootDir, MAPPING_FILE), { throwIfNoEntry: false }) !== undefined;

/** Null when the product has no `reconcile.yaml`. Never throws for one that is wrong: that is a result, and it is open. */
export function evaluateFactoryReconciliation(rootDir: string, opts: ReconcileGateOptions = {}): FactoryReconcileResult | null {
  if (!hasReconcileMapping(rootDir)) return null;
  let mappingSha: string | null = null;
  let ledgerSha: string | null = null;
  try {
    const file = path.join(rootDir, MAPPING_FILE);
    // Until it can be read as a mapping, its text stands for it: a corrected one is another result
    mappingSha = sha(readPlainFile(file, rootDir) ?? "").slice(0, 16);
    const mapping = readMapping(file, rootDir);
    mappingSha = mapping.sha;
    const record = readRecord(rootDir, opts.callerRootDir);
    ledgerSha = record?.sha ?? null;
    const runs = record && evaluateRuns(mapping, record.entries, new Date());
    if (mapping.source.engine === "sqlite") return resultOf(mapping, compareNow(rootDir, mapping, record, opts), runs, ledgerSha);
    return resultOf(mapping, undefined, runs, ledgerSha);
  } catch (err) {
    return failed(problemOf(err), mappingSha, ledgerSha);
  }
}

/** Never the message of the error, which can quote what is in the files. */
function problemOf(err: unknown): string {
  if (err instanceof LinkError) return `${MAPPING_FILE}, or a file that belongs to it, is a link or in a folder that is one`;
  if (err instanceof MappingError) return `${MAPPING_FILE} has a mistake`;
  if (err instanceof LedgerError) return "the record of runs has a line that cannot be read";
  if (err instanceof InputError) return "a file of the reconciliation cannot be read";
  if (err instanceof Error && /^The (?:source|target) '.*' does not exist\.$/s.test(err.message)) return "a database that the mapping names is not there";
  return "the comparison could not run";
}

export function failed(problem: string, mappingSha: string | null = null, ledgerSha: string | null = null): FactoryReconcileResult {
  return {
    exitCode: 2,
    state: "error",
    mappingSha,
    ledgerSha,
    evidenceSha: sha({ mapping: mappingSha, exitCode: 2, state: "error", ledger: ledgerSha, problem }),
    summary: `error: ${problem}`,
    openPoints: [`Nobody knows whether the data matches: ${problem}`],
  };
}

interface Recorded {
  sha: string;
  entries: LedgerEntry[];
}

/** The record next to the mapping, or else the one of the person (or Git's primary checkout): a worktree has none, because Git ignores it. */
function readRecord(rootDir: string, callerRootDir: string | undefined): Recorded | undefined {
  const seen = new Set<string>();
  const folders: string[] = [];
  for (const candidate of [rootDir, callerRootDir, mainCheckoutOf(rootDir)]) {
    if (!candidate) continue;
    let resolved = path.resolve(candidate);
    try { resolved = fs.realpathSync(resolved); } catch {}
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    folders.push(candidate);
  }
  for (const folder of folders) {
    const content = readPlainFile(path.join(folder, RECONCILE_FOLDER, LEDGER_FILE), folder);
    if (content !== undefined) return { sha: sha(content), entries: parseLedger(content, LEDGER_FILE) };
  }
  return undefined;
}

// --- The comparison ---------------------------------------------------------------------------------------------------

interface ComparedSummary {
  report: Outcome["report"];
  discrepancyDigest: string;
}

/** The gate is asked several times for one promotion, and a comparison can take a minute. Only for files that have not changed since. */
const compared = new Map<string, ComparedSummary>();

function fingerprintOf(file: string, workspace: string): string {
  checkPlainFile(file, workspace);
  for (const suffix of ["-wal", "-journal", "-shm"]) checkPlainFile(`${file}${suffix}`, workspace);
  return ["", "-wal", "-journal"]
    .map((suffix) => {
      const s = fs.lstatSync(`${file}${suffix}`, { throwIfNoEntry: false, bigint: true });
      return s ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") : "-";
    })
    .join("|");
}

function compareNow(rootDir: string, mapping: Mapping, record: Recorded | undefined, opts: ReconcileGateOptions): ComparedSummary {
  const key = [path.resolve(rootDir), mapping.sha, record?.sha ?? "-", fingerprintOf(mapping.source.path!, rootDir), fingerprintOf(mapping.target.path!, rootDir)].join("\n");
  const known = compared.get(key);
  if (known) return known;
  // With the record, so that an approval that is open again counts here as well
  const { report, details, discrepancyDigest } = compareSqlite(mapping, { mappingFile: MAPPING_FILE, workspace: rootDir, ...(record ? { baselines: readBaselines(mapping, record.entries) } : {}) });
  keepDetails(rootDir, `${JSON.stringify(details, null, 2)}\n`, opts);
  const summary: ComparedSummary = { report, discrepancyDigest };
  if (compared.size >= 16) compared.delete(compared.keys().next().value!);
  compared.set(key, summary);
  return summary;
}

const realOf = (folder: string): string => {
  let known = path.resolve(folder);
  while (!fs.existsSync(known)) known = path.dirname(known);
  return path.join(fs.realpathSync(known), path.relative(known, path.resolve(folder)));
};
const isInside = (folder: string, top: string): boolean => {
  const rel = path.relative(realOf(top), realOf(folder));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** The folder for the values, or undefined when every possible one is where agents work. */
export function privateFolderFor(rootDir: string, opts: ReconcileGateOptions = {}): string | undefined {
  const own = path.join("reconcile-values", sha(realOf(rootDir)).slice(0, 16));
  const candidates = opts.privateOutRoot !== undefined ? [opts.privateOutRoot] : [path.join(locateGlobalStateDir(), own), path.join(os.homedir(), ".sdd", own)];
  // The name of the folder is one that the guard hook of the agents knows
  return candidates.find((folder) => ![rootDir, opts.callerRootDir ?? rootDir].some((top) => isInside(folder, top)))?.concat(path.sep, RECONCILE_FOLDER);
}

/** For the person who decides. The result is the same without them, so a full disk does not stop the gate. */
function keepDetails(rootDir: string, content: string, opts: ReconcileGateOptions): void {
  const folder = privateFolderFor(rootDir, opts);
  if (!folder) return;
  try {
    ensureSafeOutputDir(folder, [DETAILS_FILE], { mode: 0o700 });
    fs.chmodSync(folder, 0o700); // It can have been there before
    writeSafeOutputFile(folder, DETAILS_FILE, content, { mode: 0o600 });
  } catch {
    // Not a reason to say less about the data
  }
}

// --- What came out ----------------------------------------------------------------------------------------------------

/**
 * The worse of both counts. A comparison alone does not know about a load without a cut-off or a check that is overdue, and the
 * record alone does not know what is in the databases now.
 */
function resultOf(mapping: Mapping, comparedNow: ComparedSummary | undefined, runs: RunStatus | undefined, ledgerSha: string | null): FactoryReconcileResult {
  const report = comparedNow?.report;
  const points: string[] = [];
  const states: State[] = [];
  if (report) {
    states.push(report.state);
    for (const d of report.differences) points.push(`${d.object}${d.column ? `.${d.column}` : ""}: ${d.rows === undefined ? "different" : count(d.rows, "row")} [${d.kind}]`);
    for (const { object } of report.notCompared) points.push(`${object}: not-compared`);
    for (const t of report.groups.flatMap((g) => g.tables)) if (t.checks.some((c) => c.state === "outdated")) points.push(`${t.table}: an approval is open again`);
  } else {
    // The Factory cannot look into these databases. The record, and every file of reladiff, could have been written by the agent
    // whose work is judged here, so they can make the result worse and never better.
    states.push("not-compared");
    points.push(`${mapping.source.engine} to ${mapping.target.engine}: structure and rows are not-compared by the Factory itself. It has no access to these databases, so a person has to confirm the result of 'reconcile results'`);
    if (!runs) points.push("There is no record of runs, so no comparison is known");
  }
  if (runs) {
    states.push(runs.state);
    for (const g of runs.groups) {
      if (g.own !== "matched") points.push(`Group ${g.name}: ${g.own} in the record of runs (relationships, figures or cut-off)`);
      for (const t of g.tables) if (t.state !== "matched") points.push(`${t.table} -> ${t.to}: ${t.state} in the record of runs`);
    }
  }
  const state = worst(states);
  const exitCode = EXIT_CODE[state] as 0 | 1 | 2;
  // Whatever else is wrong, an open result never comes without a reason
  if (exitCode !== 0 && points.length === 0) points.push(`The data is ${state}`);
  const all = [...new Set(points.map(printable))];
  const tables = mapping.groups.flatMap((g) => g.tables).length;
  return {
    exitCode,
    state,
    mappingSha: mapping.sha,
    ledgerSha,
    evidenceSha: sha({
      mapping: mapping.sha,
      exitCode,
      state,
      ledger: ledgerSha,
      // Stable one-way digest of every compared discrepancy (keys & values), so different discrepancies with identical counts never share an approval
      discrepancyDigest: comparedNow?.discrepancyDigest ?? null,
      // No moments: the same data gives the same result tomorrow
      compared: report && {
        groups: report.groups.map((g) => [g.name, g.state, g.checks.map((c) => [c.check, c.state]), g.tables.map((t) => [t.table, t.to, t.state, t.checks.map((c) => [c.check, c.state])])]),
        differences: report.differences.map((d) => [d.group, d.object, d.column ?? "", d.kind, d.rows ?? "", d.what]),
        open: report.notCompared.map((n) => n.object),
      },
      recorded: runs?.groups.map((g) => [g.name, g.state, g.own, g.tables.map((t) => [t.table, t.to, t.state])]),
    }),
    summary: `${state}: ${count(tables, "table")} in ${count(mapping.groups.length, "group")}, ${count(all.length, "open point")}${ledgerSha ? "" : ", no record of runs"}`,
    openPoints: exitCode === 0 ? [] : all.length > MAX_POINTS ? [...all.slice(0, MAX_POINTS), `and ${all.length - MAX_POINTS} more`] : all,
  };
}

// --- A commit instead of a folder -------------------------------------------------------------------------------------

/** The files that a mapping names, as far as they are inside of the project. */
function filesOfMapping(content: string): string[] {
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(content);
  } catch {
    return [];
  }
  const get = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? Object.entries(value).find(([k]) => k === key)?.[1] : undefined);
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const figures = list(get(raw, "groups")).flatMap((g) => list(get(g, "figures")));
  const named = [get(get(raw, "source"), "path"), get(get(raw, "target"), "path"), ...figures.flatMap((f) => [get(f, "source_sql"), get(f, "target_sql")])];
  return named.flatMap((file) => {
    if (typeof file !== "string" || path.isAbsolute(file)) return [];
    const rel = path.normalize(file).replaceAll(path.sep, "/");
    return rel === "." || rel === ".." || rel.startsWith("../") ? [] : [rel];
  });
}

/** Puts the mapping of a commit, and what it names there, into a folder for the time of `use`. */
function withFilesOf<T>(rootDir: string, ref: string, use: (folder: string, privateOutRoot: string) => T): T | null {
  const mapping = readBytesAt(rootDir, ref, MAPPING_FILE);
  if (mapping === null) return null;
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-reconcile-"));
  try {
    const folder = path.join(top, "project");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, MAPPING_FILE), mapping);
    for (const rel of filesOfMapping(mapping.toString("utf8"))) {
      const content = readBytesAt(rootDir, ref, rel);
      if (content === null) continue;
      fs.mkdirSync(path.dirname(path.join(folder, rel)), { recursive: true });
      fs.writeFileSync(path.join(folder, rel), content);
    }
    return use(folder, path.join(top, "values"));
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
}

/**
 * For a commit that is checked out nowhere. Databases that Git does not have are not there then, and those in another folder were
 * perhaps made by other code, so the result is open until a person decides.
 */
export const evaluateReconciliationAt = (rootDir: string, ref: string, callerRootDir = rootDir): FactoryReconcileResult | null =>
  withFilesOf(rootDir, ref, (folder, privateOutRoot) => evaluateFactoryReconciliation(folder, { callerRootDir, privateOutRoot }));

/** The version of the mapping in a commit, with the queries that it names. Null when there is none, or none that can be read. */
export const mappingShaAt = (rootDir: string, ref: string): string | null =>
  withFilesOf(rootDir, ref, (folder) => {
    try {
      return readMapping(path.join(folder, MAPPING_FILE), folder).sha;
    } catch {
      return null;
    }
  });

/**
 * Verifies that every tracked reconciliation input (the mapping, tracked SQLite databases, and tracked figure SQL files)
 * in `folder` matches the exact bytes committed at `candidateRef`. Returns the first drifted project-relative path, or null.
 */
export function driftedTrackedReconcileInput(rootDir: string, folder: string, candidateRef: string): string | null {
  const committedMapping = readBytesAt(rootDir, candidateRef, MAPPING_FILE);
  if (committedMapping === null) return null;
  const diskMappingPath = path.join(folder, MAPPING_FILE);
  try {
    if (!checkPlainFile(diskMappingPath, folder)) return MAPPING_FILE;
    if (!fs.readFileSync(diskMappingPath).equals(committedMapping)) return MAPPING_FILE;
  } catch {
    return MAPPING_FILE;
  }
  for (const rel of filesOfMapping(committedMapping.toString("utf8"))) {
    const committedBytes = readBytesAt(rootDir, candidateRef, rel);
    if (committedBytes === null) continue;
    const diskPath = path.join(folder, rel);
    try {
      if (!checkPlainFile(diskPath, folder)) return rel;
      if (!fs.readFileSync(diskPath).equals(committedBytes)) return rel;
      // Uncommitted SQLite WAL/journal sidecars alter what live SQLite reads compared to the committed database file
      for (const suffix of ["-wal", "-journal"]) {
        const sidecar = `${diskPath}${suffix}`;
        const st = fs.lstatSync(sidecar, { throwIfNoEntry: false });
        if (st && (st.isSymbolicLink() || st.size > 0)) return `${rel}${suffix}`;
      }
    } catch {
      return rel;
    }
  }
  return null;
}

// --- For the state of an initiative and its approval ------------------------------------------------------------------

/** What an approval of Gate 6 is about: the change, and what is known about the data. Only the change, without a `reconcile.yaml`. */
export const bindReconciliation = (changeSha: string, result: FactoryReconcileResult | null): string =>
  result ? sha(`${changeSha}\ndata_reconcile\n${result.evidenceSha}`).slice(0, 16) : changeSha;

export const reconcileCheckOf = (result: FactoryReconcileResult): SddContext["checks"][string] => ({
  status: result.exitCode === 0 ? "pass" : "fail",
  ran_at: new Date().toISOString(),
  command: "sdd-factory:data-reconcile",
  result: result.summary,
  failures: result.openPoints,
  artifact_sha: result.evidenceSha,
});
