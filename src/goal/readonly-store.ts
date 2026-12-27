import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { resolveConfinedNoSymlink, SAFE_GOAL_ID_RE } from "./spec.ts";
import {
  GOAL_DB_VERSION,
  locateGoalStateDir,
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
const READ_TRIES = 3;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Where `resolveGoalDbPath` has the database, without making the folders on the way there. */
export const resolveGoalDbPathReadonly = (rootDir: string, projectId: string, goalId: string): string => path.join(locateGoalStateDir(rootDir, projectId, goalId), "state.sqlite");

const sizeOf = (file: string): number | null => fs.statSync(file, { throwIfNoEntry: false })?.size ?? null;

/**
 * The bytes of a database in WAL mode that nobody has open, and null when it has to be opened. SQLite cannot open such a
 * file read-only without making a `-wal` and a `-shm` next to it, or refuses it. Everything is in the file itself then, so a
 * copy in memory is complete, provided that nobody began to write while it was read.
 */
function readClosedWalDatabase(dbPath: string): Buffer | null {
  for (let tries = 0; tries < READ_TRIES; tries++) {
    const wal = sizeOf(`${dbPath}-wal`);
    if (wal !== null && sizeOf(`${dbPath}-shm`) !== null) return null;
    const before = fs.statSync(dbPath);
    const bytes = fs.readFileSync(dbPath);
    if (bytes.length < 100 || bytes[18] !== 2) return null; // Not in WAL mode: then opening it makes nothing
    if (wal) throw new Error("it has changes in its '-wal' file, but the '-shm' file is gone. The next 'sdd goal resume' repairs that");
    const after = fs.statSync(dbPath);
    if (sizeOf(`${dbPath}-wal`) !== wal || after.size !== before.size || after.mtimeMs !== before.mtimeMs) continue; // Somebody opened it meanwhile
    // The two bytes say WAL, which a database in memory cannot have
    bytes[18] = 1;
    bytes[19] = 1;
    return bytes;
  }
  return null;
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
export function readGoalStoreSnapshot(rootDir: string, projectId: string, goalId: string): GoalStoreRead {
  let db: Database | undefined;
  try {
    const dbPath = resolveGoalDbPathReadonly(rootDir, projectId, goalId);
    if (!fs.existsSync(dbPath)) return { ok: false, reason: "not_found" };
    const closed = readClosedWalDatabase(dbPath);
    db = closed ? Database.deserialize(closed, { readonly: true }) : new Database(dbPath, { readonly: true });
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
    db?.close();
  }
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
