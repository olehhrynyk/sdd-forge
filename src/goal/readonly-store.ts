import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalGitCommonDir } from "../observe-state.ts";
import { resolveConfinedNoSymlink, SAFE_GOAL_ID_RE } from "./spec.ts";
import {
  GOAL_DB_VERSION,
  mapApprovalRow,
  mapDeliveryHistoryRow,
  mapEffectRow,
  mapEvidenceRecordingRow,
  mapFrictionEventRow,
  mapGroupRow,
  mapObserverEventRow,
  mapPlanApprovalRow,
  mapProofRow,
  mapProvisionalFindingRow,
  mapRunRow,
  mapSettledFindingRow,
  mapSteeringNoteRow,
  sanitizeSegment,
} from "./store.ts";
import type {
  EffectRecord,
  EvidenceRecordingRecord,
  GoalApprovalRecord,
  GoalDeliveryHistoryRecord,
  GoalFrictionEventRecord,
  GoalGroupRecord,
  GoalObserverEventRecord,
  GoalRunRecord,
  GoalSteeringNoteRecord,
  OutcomeProofRecord,
  PlanApprovalRecord,
  ProvisionalFindingRecord,
  SettledFindingRecord,
} from "./types.ts";

/**
 * Reads the database of a goal for those who only want to look: the dossier, reports, a page. It takes no lock, upgrades
 * nothing, and makes no folder and no file, also not next to the database. `GoalStore` does all of that.
 */

export interface GoalStoreSnapshot {
  ok: true;
  /** That of the file. An older one has fewer tables and columns, and what it lacks is empty here. */
  schemaVersion: number;
  /** Null: the goal was not run yet. */
  run: GoalRunRecord | null;
  /** Of this run, in all revisions of its plan. So are effects, provisional findings, notes and observer events. */
  groups: GoalGroupRecord[];
  /** Of all runs of the goal: a proof is about files and not about a run. */
  proofs: OutcomeProofRecord[];
  effects: EffectRecord[];
  approvals: GoalApprovalRecord[];
  planApprovals: PlanApprovalRecord[];
  settledFindings: SettledFindingRecord[];
  provisionalFindings: ProvisionalFindingRecord[];
  steeringNotes: GoalSteeringNoteRecord[];
  observerEvents: GoalObserverEventRecord[];
  /** Of all runs of the goal, and so are the next two. */
  frictionEvents: GoalFrictionEventRecord[];
  deliveryHistory: GoalDeliveryHistoryRecord[];
  evidenceRecordings: EvidenceRecordingRecord[];
}
export type GoalStoreRead = GoalStoreSnapshot | { ok: false; reason: "not_found" | "unreadable"; error?: string };

const BUSY_TIMEOUT_MS = 1_000;
const READ_TRIES = 5;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Pipe-only repo state directory lookup (zero temporary files created on disk even when `SDD_STATE_DIR` is unset),
 * matching `locateRepoStateDir` semantics.
 */
export function locateRepoStateDirNoTemp(rootDir: string): string {
  const envOverride = process.env.SDD_STATE_DIR?.trim();
  if (envOverride) return path.resolve(envOverride);
  const common = canonicalGitCommonDir(rootDir);
  return common ? path.join(common, "sdd-state") : path.join(path.resolve(rootDir), ".sdd/.runtime");
}

/** Where `resolveGoalDbPath` has the database, without making folders or temporary files on the way there. */
export const resolveGoalDbPathReadonly = (rootDir: string, projectId: string, goalId: string, repoStateDir?: string): string =>
  path.join(repoStateDir ?? locateRepoStateDirNoTemp(rootDir), "goals", sanitizeSegment(projectId), sanitizeSegment(goalId), "state.sqlite");

interface FileStamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

const stampOf = (file: string): FileStamp | null => {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  return st ? { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino } : null;
};

const sameStamp = (a: FileStamp | null, b: FileStamp | null): boolean =>
  a === b || (a !== null && b !== null && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino);

const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;

/**
 * The database with everything that is committed in its `-wal` file, put together in memory: what SQLite itself does when it
 * opens both, without a file, a lock or a connection that could write. SQLite cannot do that on a live database, because it
 * makes the `-shm` file anew when the last writer has just removed it. As there, a frame counts only with the salts of the
 * file and the right running checksum, and only up to the last one that ends a transaction. Null: the file cannot be read so.
 */
export function replayWalInMemory(dbBytes: Uint8Array, walBytes: Uint8Array): Buffer | null {
  const wal = Buffer.from(walBytes.buffer, walBytes.byteOffset, walBytes.byteLength);
  const main = Buffer.from(dbBytes);
  if (wal.length === 0) return main;
  if (wal.length < WAL_HEADER_BYTES) return null; // Partial/truncated WAL header is corrupt — fail closed instead of returning stale main
  const magic = wal.readUInt32BE(0);
  const pageSize = wal.readUInt32BE(8);
  if ((magic !== 0x377f0682 && magic !== 0x377f0683) || wal.readUInt32BE(4) !== 3_007_000 || pageSize < 512 || pageSize > 65_536 || (pageSize & (pageSize - 1)) !== 0) return null;
  if ((main.readUInt16BE(16) === 1 ? 65_536 : main.readUInt16BE(16)) !== pageSize) return null;
  const frameSize = WAL_FRAME_HEADER_BYTES + pageSize;
  const wordAt = magic === 0x377f0683 ? (at: number) => wal.readUInt32BE(at) : (at: number) => wal.readUInt32LE(at);
  let s0 = 0;
  let s1 = 0;
  const add = (from: number, to: number) => {
    for (let at = from; at < to; at += 8) {
      s0 = (s0 + wordAt(at) + s1) >>> 0;
      s1 = (s1 + wordAt(at + 4) + s0) >>> 0;
    }
  };
  const isNext = (at: number): boolean => wal.readUInt32BE(at) === s0 && wal.readUInt32BE(at + 4) === s1;
  add(0, 24);
  if (!isNext(24)) return null;

  const committed = new Map<number, number>();
  let open = new Map<number, number>();
  let pages = 0;
  let hitRecycledTail = false;
  let at = WAL_HEADER_BYTES;
  for (; at + frameSize <= wal.length; at += frameSize) {
    const data = at + WAL_FRAME_HEADER_BYTES;
    // Legitimate recycled WAL tail from before a checkpoint reset has different salts from the current WAL header.
    if (!wal.subarray(at + 8, at + 16).equals(wal.subarray(16, 24))) {
      hitRecycledTail = true;
      break;
    }
    add(at, at + 8);
    add(data, data + pageSize);
    const page = wal.readUInt32BE(at);
    // Salts match the current WAL generation, so a bad checksum or page 0 indicates active-frame corruption — fail closed.
    if (!isNext(at + 16) || page === 0) return null;
    open.set(page, data);
    const size = wal.readUInt32BE(at + 4);
    if (size === 0) continue;
    for (const [number, from] of open) committed.set(number, from);
    open = new Map();
    pages = size;
  }
  // Trailing bytes without a recycled-tail boundary indicate a truncated active frame — fail closed.
  if (!hitRecycledTail && at !== wal.length) return null;
  if (pages === 0) return main;
  const whole = Buffer.alloc(pages * pageSize);
  main.copy(whole, 0, 0, Math.min(main.length, whole.length));
  for (const [number, from] of committed) if (number <= pages) wal.copy(whole, (number - 1) * pageSize, from, from + pageSize);
  return whole;
}

/** In memory, and marked as a database without a `-wal` file, so that SQLite does not look for one. */
function openInMemory(bytes: Buffer): Database {
  bytes[18] = 1;
  bytes[19] = 1;
  return Database.deserialize(bytes, { readonly: true });
}

export interface SnapshotOptions {
  /** Makes no file at all, also no private copy in the temporary folder, and opens nothing that could write. */
  noTempCopy?: boolean;
  /** Pre-resolved repo state dir so scanning many goals does not re-run git for each one. */
  repoStateDir?: string;
}

/**
 * Opens a consistent snapshot of `dbPath` WITHOUT EVER allowing SQLite to create `-wal` or `-shm` sidecars next to the
 * live file (closing the TOCTOU race where the last writer unlinks sidecars right before `open`).
 * - Rollback-journal DBs (header byte 18 !== 2) open directly `{ readonly: true }` (SQLite never creates sidecars for them).
 * - WAL-mode DBs with no WAL frames are deserialized directly in memory (header bytes 18/19 flipped to 1).
 * - WAL-mode DBs with active WAL frames are copied atomically (verified by before/after stat stamps + `PRAGMA quick_check`)
 *   into a private temp dir and opened there, never touching the live goal state directory. With `noTempCopy` they are
 *   put together in memory instead, and what cannot be read that way is an error.
 */
function openSnapshotDatabase(dbPath: string, { noTempCopy = false }: SnapshotOptions = {}): { db: Database; cleanup: () => void } {
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  for (let tries = 0; tries < READ_TRIES; tries++) {
    const dbBefore = stampOf(dbPath);
    if (!dbBefore) throw new Error("database disappeared");
    const walBefore = stampOf(walPath);
    const shmBefore = stampOf(shmPath);
    let dbBytes: Buffer;
    let walBytes: Buffer | null = null;
    try {
      dbBytes = fs.readFileSync(dbPath);
      if (walBefore && walBefore.size > 0) {
        if (!shmBefore) {
          throw new Error("it has changes in its '-wal' file, but the '-shm' file is gone. The next 'sdd goal resume' repairs that");
        }
        walBytes = fs.readFileSync(walPath);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT" && tries + 1 < READ_TRIES) continue;
      throw err;
    }

    // Non-WAL database (or too small/corrupt to be WAL): open read-only directly; SQLite creates no sidecars.
    if (dbBytes.length < 100 || dbBytes[18] !== 2) {
      if (noTempCopy && walBytes) throw new Error("its '-wal' file does not belong to it");
      const db = new Database(dbPath, { readonly: true });
      return { db, cleanup: () => db.close() };
    }

    const dbAfter = stampOf(dbPath);
    const walAfter = stampOf(walPath);
    if (!sameStamp(dbBefore, dbAfter) || !sameStamp(walBefore, walAfter)) {
      continue; // Concurrent commit/checkpoint/close — retry cleanly
    }

    if (!walBytes || walBytes.length === 0) {
      // Cleanly checkpointed WAL DB: flip journal mode bytes to rollback in memory and deserialize directly.
      const db = openInMemory(dbBytes);
      return { db, cleanup: () => db.close() };
    }

    if (noTempCopy) {
      const replayed = replayWalInMemory(dbBytes, walBytes);
      if (!replayed) throw new Error("it has changes in its '-wal' file that cannot be read without opening it for writing");
      const db = openInMemory(replayed);
      const check = db.query("PRAGMA quick_check(1)").get() as { quick_check?: string } | null;
      if (check?.quick_check === "ok") return { db, cleanup: () => db.close() };
      db.close();
      if (tries + 1 < READ_TRIES) continue;
      throw new Error(`snapshot integrity check failed: ${check?.quick_check ?? "unknown"}`);
    }

    // Active WAL DB with live frames: replay safely inside a private temp dir (zero writes in live goal state dir!).
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-goal-ro-"));
    const tmpDbPath = path.join(tmpDir, "state.sqlite");
    let db: Database | undefined;
    try {
      fs.writeFileSync(tmpDbPath, dbBytes);
      fs.writeFileSync(`${tmpDbPath}-wal`, walBytes);
      db = new Database(tmpDbPath);
      const check = db.query("PRAGMA quick_check(1)").get() as { quick_check?: string } | null;
      if (check?.quick_check !== "ok") {
        db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
        if (tries + 1 < READ_TRIES) continue;
        throw new Error(`snapshot integrity check failed: ${check?.quick_check ?? "unknown"}`);
      }
      const opened = db;
      return {
        db: opened,
        cleanup: () => {
          try {
            opened.close();
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        },
      };
    } catch (err) {
      try {
        db?.close();
      } catch {
        // ignore close error
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (tries + 1 < READ_TRIES) continue;
      throw err;
    }
  }
  throw new Error("could not capture a stable read-only snapshot of state.sqlite while a writer was active");
}

type Row = Record<string, unknown>;

function readSnapshot(db: Database, goalId: string): GoalStoreSnapshot {
  const schemaVersion = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (schemaVersion > GOAL_DB_VERSION) throw new Error(`it was written by a newer version of sdd (schema ${schemaVersion}, this one knows ${GOAL_DB_VERSION})`);
  const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name));
  const columnsOf = (table: string) => new Set((db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
  /** All rows of a table that have these values, in the order in which they were written. None when the table is not there. */
  const read = <T>(table: string, map: (row: Row) => T, where: Record<string, string | undefined> = {}): T[] => {
    if (!tables.has(table)) return [];
    const columns = columnsOf(table);
    const given = Object.entries(where);
    if (given.some(([column, value]) => value === undefined || !columns.has(column))) return [];
    return (db
      .query(`SELECT * FROM ${table} ${given.length > 0 ? `WHERE ${given.map(([column]) => `${column} = ?`).join(" AND ")}` : ""} ORDER BY rowid ASC`)
      .all(...given.map(([, value]) => value!)) as Row[]).map((row) => map(row));
  };
  const [run = null] = read("goal_runs", mapRunRow, { goal_id: goalId });
  const ofGoal = { goal_id: goalId };
  const ofRun = { run_id: run?.runId };
  return {
    ok: true,
    schemaVersion,
    run,
    groups: read("goal_groups", mapGroupRow, ofRun),
    proofs: read("proofs", mapProofRow),
    effects: read("effects", mapEffectRow, ofRun),
    approvals: read("approvals", mapApprovalRow, ofGoal),
    planApprovals: read("plan_approvals", mapPlanApprovalRow, ofGoal),
    settledFindings: read("settled_findings", mapSettledFindingRow, ofGoal),
    provisionalFindings: read("provisional_findings", mapProvisionalFindingRow, ofRun),
    steeringNotes: read("goal_steering_notes", mapSteeringNoteRow, ofRun),
    observerEvents: read("goal_observer_events", mapObserverEventRow, ofRun),
    frictionEvents: read("goal_friction_events", mapFrictionEventRow, ofGoal),
    deliveryHistory: read("goal_delivery_history", mapDeliveryHistoryRow, ofGoal),
    evidenceRecordings: read("evidence_recordings", mapEvidenceRecordingRow, ofGoal),
  };
}

/** All of a goal's database as it was at one moment, also while a run writes to it. Whatever goes wrong is a result and no error. */
export function readGoalStoreSnapshot(rootDir: string, projectId: string, goalId: string, opts: SnapshotOptions = {}): GoalStoreRead {
  let cleanup: (() => void) | undefined;
  try {
    const dbPath = resolveGoalDbPathReadonly(rootDir, projectId, goalId, opts.repoStateDir);
    if (!fs.existsSync(dbPath)) return { ok: false, reason: "not_found" };
    const opened = openSnapshotDatabase(dbPath, opts);
    cleanup = opened.cleanup;
    const { db } = opened;
    if (opts.noTempCopy) db.exec("PRAGMA query_only = ON;");
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    db.exec("BEGIN DEFERRED;"); // Every query below sees the same state
    try {
      return readSnapshot(db, goalId);
    } finally {
      db.exec("ROLLBACK;");
    }
  } catch (err) {
    return { ok: false, reason: "unreadable", error: messageOf(err) };
  } finally {
    cleanup?.();
  }
}

/** What a call was charged, by the goal's own database at `dbPath`. Null: that does not say. Makes no file next to it either. */
export type SettledEffectLookup =
  | { state: "not_found" }
  | { state: "found"; status: string | null; settledUsd: number | null }
  | { state: "unreadable"; error: string };

/** Reads one effect's status and settled USD without creating sidecars, distinguishing missing files from unreadable DBs. */
export function readSettledEffectState(dbPath: string, effectId: string): SettledEffectLookup {
  if (!fs.existsSync(dbPath)) return { state: "not_found" };
  let cleanup: (() => void) | undefined;
  try {
    const opened = openSnapshotDatabase(dbPath);
    cleanup = opened.cleanup;
    const row = opened.db.query("SELECT status, settled_usd FROM effects WHERE effect_id = ?").get(effectId) as { status: string; settled_usd: number } | null;
    if (!row) return { state: "found", status: null, settledUsd: null };
    return { state: "found", status: String(row.status), settledUsd: Number.isFinite(row.settled_usd) ? row.settled_usd : null };
  } catch (err) {
    return { state: "unreadable", error: messageOf(err) };
  } finally {
    cleanup?.();
  }
}

export function readSettledEffectUsd(dbPath: string, effectId: string): number | null {
  const res = readSettledEffectState(dbPath, effectId);
  return res.state === "found" ? res.settledUsd : null;
}

/** The goals that have a `.sdd/goals/<id>/goal.yaml`, sorted. What is behind a symlink is left out: it can lead out of the project. */
export function discoverGoalIdsReadonly(rootDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(resolveConfinedNoSymlink(rootDir, ".sdd/goals", "goals"), { withFileTypes: true });
  } catch {
    return []; // There are none, or the folder itself leads somewhere else
  }
  return entries
    .filter((entry) => {
      if (!entry.isDirectory() || !SAFE_GOAL_ID_RE.test(entry.name)) return false;
      try {
        return fs.statSync(resolveConfinedNoSymlink(rootDir, `.sdd/goals/${entry.name}/goal.yaml`, "goal")).isFile();
      } catch {
        return false;
      }
    })
    .map((entry) => entry.name)
    .sort();
}
