import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteFileSync, resolveRepoStateDir } from "../factory/concurrency.ts";
import { RunError, type ProblemCode } from "../factory/problems.ts";
import { runCommand } from "../run-command.ts";
import type {
  EffectClass,
  EffectRecord,
  EffectStatus,
  GoalApprovalRecord,
  GoalRunRecord,
  GoalStatus,
  OutcomeProofRecord,
  OwnerLockHandle,
  PendingEditRecord,
} from "./types.ts";

function sanitizeSegment(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
}

export function resolveGoalStateDir(rootDir: string, projectId: string, goalId: string): string {
  const dir = path.join(resolveRepoStateDir(rootDir), "goals", sanitizeSegment(projectId), sanitizeSegment(goalId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveGoalDbPath(rootDir: string, projectId: string, goalId: string): string {
  return path.join(resolveGoalStateDir(rootDir, projectId, goalId), "state.sqlite");
}

export function getProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") return null;
  const proc = runCommand(["ps", "-o", "lstart=", "-p", String(pid)], { timeout: 2_000 });
  if (proc.exitCode !== 0) return null;
  const out = new TextDecoder().decode(proc.stdout).trim();
  return out || null;
}

export function isProcessAliveWithIdentity(pid: number, expectedStartTime?: string | null): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EPERM") return false;
  }
  if (expectedStartTime) {
    const actual = getProcessStartTime(pid);
    if (actual && actual !== expectedStartTime) return false;
  }
  return true;
}

/**
 * Checks whether EITHER the process leader (with start-time identity) OR ANY surviving descendant
 * in its detached POSIX process group (`-pid`) is still alive (Finding #14).
 */
export function isProcessGroupAlive(pid: number, expectedStartTime?: string | null): boolean {
  if (isProcessAliveWithIdentity(pid, expectedStartTime)) return true;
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

interface OwnerLockPayload {
  ownerId: string;
  host: string;
  pid: number;
  processStartTime: string | null;
  acquiredAt: string;
  heartbeatAt: string;
}

export class GoalStore {
  private readonly db: Database;
  readonly dbPath: string;
  readonly stateDir: string;

  constructor(
    rootDir: string,
    projectId: string,
    goalId: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.stateDir = resolveGoalStateDir(rootDir, projectId, goalId);
    this.dbPath = path.join(this.stateDir, "state.sqlite");
    this.db = new Database(this.dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS goal_runs (
        goal_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        spec_sha TEXT NOT NULL,
        verification_plan_sha TEXT,
        plan_revision INTEGER NOT NULL DEFAULT 1,
        base_branch TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        candidate_sha TEXT,
        candidate_tree_sha TEXT,
        verified_base_sha TEXT,
        initiative_id TEXT NOT NULL,
        worktree_dir TEXT,
        branch_name TEXT,
        status TEXT NOT NULL,
        repairs_used INTEGER NOT NULL DEFAULT 0,
        base_refreshes_used INTEGER NOT NULL DEFAULT 0,
        spent_usd REAL NOT NULL DEFAULT 0,
        limit_usd REAL,
        problem_code TEXT,
        problem_detail TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS effects (
        effect_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        group_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        input_digest TEXT NOT NULL,
        effect_class TEXT NOT NULL,
        status TEXT NOT NULL,
        pid INTEGER,
        process_start_time TEXT,
        reserved_usd REAL NOT NULL DEFAULT 0,
        settled_usd REAL NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS proofs (
        proof_key TEXT PRIMARY KEY,
        outcome_id TEXT NOT NULL,
        candidate_sha TEXT NOT NULL,
        tree_sha TEXT NOT NULL,
        checker_blobs_sha TEXT NOT NULL,
        verification_plan_sha TEXT NOT NULL,
        allowlisted_env_digest TEXT NOT NULL,
        verdict TEXT NOT NULL,
        tests_executed INTEGER NOT NULL,
        tests_passed INTEGER NOT NULL,
        tests_failed INTEGER NOT NULL,
        tests_skipped INTEGER NOT NULL,
        metric_value REAL,
        reused_from_cache INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        verified_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS coordinator_lock (
        lock_name TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        host TEXT NOT NULL,
        pid INTEGER NOT NULL,
        process_start_time TEXT,
        acquired_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_edits (
        run_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        task_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        work_dir TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        reviewed_tree_sha TEXT NOT NULL,
        result_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, plan_revision, task_id, stage, base_sha)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        candidate_sha TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        spec_sha TEXT NOT NULL,
        verification_plan_sha TEXT,
        notes TEXT,
        approved_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Acquires an exclusive coordinator ownership lock transactionally inside SQLite (`BEGIN IMMEDIATE`),
   * eliminating partial-write and stale-unlink races (Finding #14).
   */
  acquireOwnerLock(): OwnerLockHandle {
    const ownerId = `coord-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const host = os.hostname();
    const startTime = getProcessStartTime(process.pid);
    const nowIso = this.now().toISOString();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .query("SELECT * FROM coordinator_lock WHERE lock_name = 'coordinator'")
        .get() as Record<string, unknown> | null;
      if (existing) {
        const exHost = String(existing.host ?? "");
        const exPid = Number(existing.pid ?? 0);
        const exStart = existing.process_start_time ? String(existing.process_start_time) : null;
        if (exHost === host && isProcessAliveWithIdentity(exPid, exStart)) {
          this.db.exec("ROLLBACK;");
          throw new RunError(
            "busy",
            `Goal coordinator is already running (pid=${exPid}, owner=${String(existing.owner_id)}).`,
          );
        }
      }
      this.db
        .query(`
          INSERT INTO coordinator_lock (lock_name, owner_id, host, pid, process_start_time, acquired_at, heartbeat_at)
          VALUES ('coordinator', ?, ?, ?, ?, ?, ?)
          ON CONFLICT(lock_name) DO UPDATE SET
            owner_id = excluded.owner_id,
            host = excluded.host,
            pid = excluded.pid,
            process_start_time = excluded.process_start_time,
            acquired_at = excluded.acquired_at,
            heartbeat_at = excluded.heartbeat_at
        `)
        .run(ownerId, host, process.pid, startTime, nowIso, nowIso);
      this.db.exec("COMMIT;");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // already rolled back
      }
      throw err;
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try {
        this.db
          .query("DELETE FROM coordinator_lock WHERE lock_name = 'coordinator' AND owner_id = ?")
          .run(ownerId);
      } catch {
        // db may already be closed
      }
    };

    return { ownerId, lockPath: this.dbPath, release };
  }

  getRun(goalId: string): GoalRunRecord | null {
    const row = this.db
      .query("SELECT * FROM goal_runs WHERE goal_id = ?")
      .get(goalId) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      goalId: String(row.goal_id),
      runId: String(row.run_id),
      specSha: String(row.spec_sha),
      verificationPlanSha: row.verification_plan_sha ? String(row.verification_plan_sha) : null,
      planRevision: Number(row.plan_revision),
      baseBranch: String(row.base_branch),
      baseSha: String(row.base_sha),
      candidateSha: row.candidate_sha ? String(row.candidate_sha) : null,
      candidateTreeSha: row.candidate_tree_sha ? String(row.candidate_tree_sha) : null,
      verifiedBaseSha: row.verified_base_sha ? String(row.verified_base_sha) : null,
      initiativeId: String(row.initiative_id),
      worktreeDir: row.worktree_dir ? String(row.worktree_dir) : null,
      branchName: row.branch_name ? String(row.branch_name) : null,
      status: String(row.status) as GoalStatus,
      repairsUsed: Number(row.repairs_used),
      baseRefreshesUsed: Number(row.base_refreshes_used),
      spentUsd: Number(row.spent_usd),
      limitUsd: row.limit_usd !== null && row.limit_usd !== undefined ? Number(row.limit_usd) : null,
      problemCode: row.problem_code ? (String(row.problem_code) as ProblemCode) : null,
      problemDetail: row.problem_detail ? String(row.problem_detail) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  upsertRun(run: GoalRunRecord): GoalRunRecord {
    const updatedAt = this.now().toISOString();
    this.db
      .query(`
        INSERT INTO goal_runs (
          goal_id, run_id, spec_sha, verification_plan_sha, plan_revision,
          base_branch, base_sha, candidate_sha, candidate_tree_sha, verified_base_sha,
          initiative_id, worktree_dir, branch_name, status, repairs_used,
          base_refreshes_used, spent_usd, limit_usd, problem_code, problem_detail,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(goal_id) DO UPDATE SET
          run_id = excluded.run_id,
          spec_sha = excluded.spec_sha,
          verification_plan_sha = excluded.verification_plan_sha,
          plan_revision = excluded.plan_revision,
          base_branch = excluded.base_branch,
          base_sha = excluded.base_sha,
          candidate_sha = excluded.candidate_sha,
          candidate_tree_sha = excluded.candidate_tree_sha,
          verified_base_sha = excluded.verified_base_sha,
          initiative_id = excluded.initiative_id,
          worktree_dir = excluded.worktree_dir,
          branch_name = excluded.branch_name,
          status = excluded.status,
          repairs_used = excluded.repairs_used,
          base_refreshes_used = excluded.base_refreshes_used,
          spent_usd = excluded.spent_usd,
          limit_usd = excluded.limit_usd,
          problem_code = excluded.problem_code,
          problem_detail = excluded.problem_detail,
          updated_at = excluded.updated_at
      `)
      .run(
        run.goalId,
        run.runId,
        run.specSha,
        run.verificationPlanSha,
        run.planRevision,
        run.baseBranch,
        run.baseSha,
        run.candidateSha,
        run.candidateTreeSha,
        run.verifiedBaseSha,
        run.initiativeId,
        run.worktreeDir,
        run.branchName,
        run.status,
        run.repairsUsed,
        run.baseRefreshesUsed,
        run.spentUsd,
        run.limitUsd,
        run.problemCode,
        run.problemDetail,
        run.createdAt,
        updatedAt,
      );
    return { ...run, updatedAt };
  }

  recordEffectIntent(input: {
    effectId: string;
    runId: string;
    planRevision: number;
    groupId: string;
    stepId: string;
    attempt: number;
    inputDigest: string;
    effectClass: EffectClass;
    reservedUsd?: number;
    metadata?: Record<string, unknown>;
  }): EffectRecord {
    const existing = this.getEffect(input.effectId);
    if (existing) return existing;
    const ts = this.now().toISOString();
    const rec: EffectRecord = {
      effectId: input.effectId,
      runId: input.runId,
      planRevision: input.planRevision,
      groupId: input.groupId,
      stepId: input.stepId,
      attempt: input.attempt,
      inputDigest: input.inputDigest,
      effectClass: input.effectClass,
      status: "pending",
      pid: null,
      processStartTime: null,
      reservedUsd: input.reservedUsd ?? 0,
      settledUsd: 0,
      metadata: input.metadata ?? {},
      createdAt: ts,
      updatedAt: ts,
    };
    this.db
      .query(`
        INSERT INTO effects (
          effect_id, run_id, plan_revision, group_id, step_id, attempt, input_digest,
          effect_class, status, pid, process_start_time, reserved_usd, settled_usd,
          metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        rec.effectId,
        rec.runId,
        rec.planRevision,
        rec.groupId,
        rec.stepId,
        rec.attempt,
        rec.inputDigest,
        rec.effectClass,
        rec.status,
        rec.pid,
        rec.processStartTime,
        rec.reservedUsd,
        rec.settledUsd,
        JSON.stringify(rec.metadata),
        rec.createdAt,
        rec.updatedAt,
      );
    return rec;
  }

  attachEffectPid(effectId: string, pid: number, processStartTime?: string | null): void {
    const ts = this.now().toISOString();
    const start = processStartTime ?? getProcessStartTime(pid);
    this.db
      .query("UPDATE effects SET pid = ?, process_start_time = ?, updated_at = ? WHERE effect_id = ?")
      .run(pid, start, ts, effectId);
  }

  settleEffect(
    effectId: string,
    status: Exclude<EffectStatus, "pending">,
    settledUsd: number,
    metadataPatch?: Record<string, unknown>,
  ): EffectRecord {
    const existing = this.getEffect(effectId);
    if (!existing) throw new Error(`Effect '${effectId}' not found.`);
    const mergedMeta = metadataPatch ? { ...existing.metadata, ...metadataPatch } : existing.metadata;
    const ts = this.now().toISOString();
    this.db
      .query("UPDATE effects SET status = ?, settled_usd = ?, metadata_json = ?, updated_at = ? WHERE effect_id = ?")
      .run(status, settledUsd, JSON.stringify(mergedMeta), ts, effectId);
    return { ...existing, status, settledUsd, metadata: mergedMeta, updatedAt: ts };
  }

  getEffect(effectId: string): EffectRecord | null {
    const row = this.db
      .query("SELECT * FROM effects WHERE effect_id = ?")
      .get(effectId) as Record<string, unknown> | null;
    return row ? this.mapEffect(row) : null;
  }

  listPendingEffects(runId?: string): EffectRecord[] {
    const rows = (
      runId
        ? this.db.query("SELECT * FROM effects WHERE status = 'pending' AND run_id = ? ORDER BY created_at ASC").all(runId)
        : this.db.query("SELECT * FROM effects WHERE status = 'pending' ORDER BY created_at ASC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEffect(r));
  }

  listEffects(runId?: string): EffectRecord[] {
    const rows = (
      runId
        ? this.db.query("SELECT * FROM effects WHERE run_id = ? ORDER BY created_at ASC").all(runId)
        : this.db.query("SELECT * FROM effects ORDER BY created_at ASC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEffect(r));
  }

  /**
   * Total USD charged across all settled/abandoned effects plus pending reservations.
   * Ensures interrupted paid LLM calls are never under-counted on crash recovery (E6).
   */
  totalCommittedSpendUsd(runId: string): number {
    const row = this.db
      .query(`
        SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN reserved_usd ELSE settled_usd END), 0) AS total
        FROM effects
        WHERE run_id = ?
      `)
      .get(runId) as { total: number } | null;
    return Math.round((row?.total ?? 0) * 10_000) / 10_000;
  }

  private mapEffect(row: Record<string, unknown>): EffectRecord {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(String(row.metadata_json ?? "{}")) as Record<string, unknown>;
    } catch {
      metadata = {};
    }
    return {
      effectId: String(row.effect_id),
      runId: String(row.run_id),
      planRevision: Number(row.plan_revision),
      groupId: String(row.group_id),
      stepId: String(row.step_id),
      attempt: Number(row.attempt),
      inputDigest: String(row.input_digest),
      effectClass: String(row.effect_class) as EffectClass,
      status: String(row.status) as EffectStatus,
      pid: row.pid !== null && row.pid !== undefined ? Number(row.pid) : null,
      processStartTime: row.process_start_time ? String(row.process_start_time) : null,
      reservedUsd: Number(row.reserved_usd),
      settledUsd: Number(row.settled_usd),
      metadata,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  /**
   * Reconciles pending unqueryable paid LLM effects after a crash (E6):
   * terminates any still-living process group, charges the full worst-case reservation,
   * and marks the effect `abandoned` so resume can safely redispatch within budget.
   */
  reconcileInterruptedPaidEffects(
    runId: string,
    opts?: {
      isAlive?: (pid: number, startTime: string | null) => boolean;
      killPid?: (pid: number) => void;
    },
  ): EffectRecord[] {
    const isAlive = opts?.isAlive ?? isProcessGroupAlive;
    const killPid =
      opts?.killPid ??
      ((pid: number) => {
        if (process.platform !== "win32" && pid > 1) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // fall back to direct pid
          }
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already dead
        }
      });

    // Persistently block resume if any earlier effect was left in unresolved 'unknown' state (Finding #14)
    const unresolved = this.db
      .query("SELECT * FROM effects WHERE run_id = ? AND status = 'unknown' ORDER BY created_at ASC")
      .all(runId) as Record<string, unknown>[];
    if (unresolved.length > 0) {
      const first = this.mapEffect(unresolved[0]);
      if (first.pid && isAlive(first.pid, first.processStartTime)) {
        killPid(first.pid);
      }
      throw new RunError(
        "unknown-effect",
        `Run '${runId}' has ${unresolved.length} unresolved 'unknown' effect(s) (first: ${first.effectId}, pid=${first.pid ?? "none"}). Confirm termination and resolve before resuming.`,
      );
    }

    const abandoned: EffectRecord[] = [];
    for (const effect of this.listPendingEffects(runId)) {
      if (effect.effectClass !== "paid_llm") continue;
      if (effect.pid && isAlive(effect.pid, effect.processStartTime)) {
        killPid(effect.pid);
        // Confirm entire process-group termination before marking abandoned (Finding #14)
        const deadline = Date.now() + 1_500;
        while (Date.now() < deadline && isAlive(effect.pid, effect.processStartTime)) {
          Bun.sleepSync(40);
        }
        if (isAlive(effect.pid, effect.processStartTime)) {
          this.settleEffect(effect.effectId, "unknown", Math.max(effect.settledUsd, effect.reservedUsd), {
            unknownReason: `Process group ${effect.pid} remained alive after termination attempt.`,
          });
          throw new RunError(
            "unknown-effect",
            `Interrupted paid worker process (pid=${effect.pid}, effect=${effect.effectId}) could not be confirmed dead.`,
          );
        }
      }
      const charged = Math.max(effect.settledUsd, effect.reservedUsd);
      abandoned.push(
        this.settleEffect(effect.effectId, "abandoned", charged, {
          abandonedAt: this.now().toISOString(),
          abandonedReason: "interrupted_unqueryable_paid_call",
        }),
      );
    }
    return abandoned;
  }

  getPendingEdit(key: {
    runId: string;
    planRevision: number;
    taskId: string;
    stage: string;
    baseSha: string;
  }): PendingEditRecord | null {
    const row = this.db
      .query(`
        SELECT * FROM pending_edits
        WHERE run_id = ? AND plan_revision = ? AND task_id = ? AND stage = ? AND base_sha = ?
      `)
      .get(key.runId, key.planRevision, key.taskId, key.stage, key.baseSha) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      runId: String(row.run_id),
      planRevision: Number(row.plan_revision),
      taskId: String(row.task_id),
      stage: String(row.stage),
      baseSha: String(row.base_sha),
      workDir: String(row.work_dir),
      branchName: String(row.branch_name),
      reviewedTreeSha: String(row.reviewed_tree_sha),
      resultJson: String(row.result_json),
      updatedAt: String(row.updated_at),
    };
  }

  savePendingEdit(record: Omit<PendingEditRecord, "updatedAt">): void {
    const nowIso = this.now().toISOString();
    this.db
      .query(`
        INSERT INTO pending_edits (
          run_id, plan_revision, task_id, stage, base_sha,
          work_dir, branch_name, reviewed_tree_sha, result_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, plan_revision, task_id, stage, base_sha) DO UPDATE SET
          work_dir = excluded.work_dir,
          branch_name = excluded.branch_name,
          reviewed_tree_sha = excluded.reviewed_tree_sha,
          result_json = excluded.result_json,
          updated_at = excluded.updated_at
      `)
      .run(
        record.runId,
        record.planRevision,
        record.taskId,
        record.stage,
        record.baseSha,
        record.workDir,
        record.branchName,
        record.reviewedTreeSha,
        record.resultJson,
        nowIso,
      );
  }

  clearPendingEdit(key: {
    runId: string;
    planRevision: number;
    taskId: string;
    stage: string;
    baseSha: string;
  }): void {
    this.db
      .query(`
        DELETE FROM pending_edits
        WHERE run_id = ? AND plan_revision = ? AND task_id = ? AND stage = ? AND base_sha = ?
      `)
      .run(key.runId, key.planRevision, key.taskId, key.stage, key.baseSha);
  }

  /**
   * Finds a previously completed effect matching logical step + input digest so resume never replays
   * a completed paid call (Finding #13).
   */
  findCompletedEffect(runId: string, planRevision: number, stepId: string, inputDigest: string): EffectRecord | null {
    const row = this.db
      .query(`
        SELECT * FROM effects
        WHERE run_id = ? AND plan_revision = ? AND step_id = ? AND input_digest = ? AND status = 'completed'
        ORDER BY updated_at DESC
        LIMIT 1
      `)
      .get(runId, planRevision, stepId, inputDigest) as Record<string, unknown> | null;
    return row ? this.mapEffect(row) : null;
  }

  getCachedProof(proofKey: string): OutcomeProofRecord | null {
    const row = this.db
      .query("SELECT * FROM proofs WHERE proof_key = ?")
      .get(proofKey) as Record<string, unknown> | null;
    return row ? this.mapProof(row) : null;
  }

  saveProof(proof: OutcomeProofRecord): OutcomeProofRecord {
    this.db
      .query(`
        INSERT INTO proofs (
          proof_key, outcome_id, candidate_sha, tree_sha, checker_blobs_sha,
          verification_plan_sha, allowlisted_env_digest, verdict, tests_executed,
          tests_passed, tests_failed, tests_skipped, metric_value, reused_from_cache,
          summary, details_json, verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(proof_key) DO UPDATE SET
          candidate_sha = excluded.candidate_sha,
          verdict = excluded.verdict,
          tests_executed = excluded.tests_executed,
          tests_passed = excluded.tests_passed,
          tests_failed = excluded.tests_failed,
          tests_skipped = excluded.tests_skipped,
          metric_value = excluded.metric_value,
          reused_from_cache = excluded.reused_from_cache,
          summary = excluded.summary,
          details_json = excluded.details_json,
          verified_at = excluded.verified_at
      `)
      .run(
        proof.proofKey,
        proof.outcomeId,
        proof.candidateSha,
        proof.treeSha,
        proof.checkerBlobsSha,
        proof.verificationPlanSha,
        proof.allowlistedEnvDigest,
        proof.verdict,
        proof.testsExecuted,
        proof.testsPassed,
        proof.testsFailed,
        proof.testsSkipped,
        proof.metricValue,
        proof.reusedFromCache ? 1 : 0,
        proof.summary,
        JSON.stringify(proof.details),
        proof.verifiedAt,
      );
    return proof;
  }

  listProofsForTree(treeSha: string, verificationPlanSha: string): OutcomeProofRecord[] {
    const rows = this.db
      .query("SELECT * FROM proofs WHERE tree_sha = ? AND verification_plan_sha = ? ORDER BY outcome_id ASC")
      .all(treeSha, verificationPlanSha) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProof(r));
  }

  private mapProof(row: Record<string, unknown>): OutcomeProofRecord {
    let details: Record<string, unknown> = {};
    try {
      details = JSON.parse(String(row.details_json ?? "{}")) as Record<string, unknown>;
    } catch {
      details = {};
    }
    return {
      proofKey: String(row.proof_key),
      outcomeId: String(row.outcome_id),
      candidateSha: String(row.candidate_sha),
      treeSha: String(row.tree_sha),
      checkerBlobsSha: String(row.checker_blobs_sha),
      verificationPlanSha: String(row.verification_plan_sha),
      allowlistedEnvDigest: String(row.allowlisted_env_digest),
      verdict: String(row.verdict) as OutcomeProofRecord["verdict"],
      testsExecuted: Number(row.tests_executed),
      testsPassed: Number(row.tests_passed),
      testsFailed: Number(row.tests_failed),
      testsSkipped: Number(row.tests_skipped),
      metricValue: row.metric_value !== null && row.metric_value !== undefined ? Number(row.metric_value) : null,
      reusedFromCache: Number(row.reused_from_cache) === 1,
      summary: String(row.summary),
      details,
      verifiedAt: String(row.verified_at),
    };
  }

  recordApproval(input: {
    goalId: string;
    runId: string;
    gateId: string;
    actor: string;
    candidateSha: string;
    planRevision: number;
    specSha: string;
    verificationPlanSha: string | null;
    notes?: string;
  }): GoalApprovalRecord {
    const approvedAt = this.now().toISOString();
    const res = this.db
      .query(`
        INSERT INTO approvals (
          goal_id, run_id, gate_id, actor, candidate_sha, plan_revision,
          spec_sha, verification_plan_sha, notes, approved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.goalId,
        input.runId,
        input.gateId,
        input.actor,
        input.candidateSha,
        input.planRevision,
        input.specSha,
        input.verificationPlanSha,
        input.notes ?? null,
        approvedAt,
      );
    return {
      id: Number(res.lastInsertRowid),
      goalId: input.goalId,
      runId: input.runId,
      gateId: input.gateId,
      actor: input.actor,
      candidateSha: input.candidateSha,
      planRevision: input.planRevision,
      specSha: input.specSha,
      verificationPlanSha: input.verificationPlanSha,
      notes: input.notes ?? null,
      approvedAt,
    };
  }

  hasCurrentApproval(query: {
    goalId: string;
    gateId: string;
    candidateSha: string;
    planRevision: number;
    specSha: string;
    verificationPlanSha: string | null;
  }): GoalApprovalRecord | null {
    const row = this.db
      .query(`
        SELECT * FROM approvals
        WHERE goal_id = ?
          AND gate_id = ?
          AND candidate_sha = ?
          AND plan_revision = ?
          AND spec_sha = ?
          AND (verification_plan_sha IS ? OR verification_plan_sha = ?)
        ORDER BY id DESC
        LIMIT 1
      `)
      .get(
        query.goalId,
        query.gateId,
        query.candidateSha,
        query.planRevision,
        query.specSha,
        query.verificationPlanSha,
        query.verificationPlanSha,
      ) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      id: Number(row.id),
      goalId: String(row.goal_id),
      runId: String(row.run_id),
      gateId: String(row.gate_id),
      actor: String(row.actor),
      candidateSha: String(row.candidate_sha),
      planRevision: Number(row.plan_revision),
      specSha: String(row.spec_sha),
      verificationPlanSha: row.verification_plan_sha ? String(row.verification_plan_sha) : null,
      notes: row.notes ? String(row.notes) : null,
      approvedAt: String(row.approved_at),
    };
  }

  listApprovals(goalId: string): GoalApprovalRecord[] {
    const rows = this.db
      .query("SELECT * FROM approvals WHERE goal_id = ? ORDER BY id ASC")
      .all(goalId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      goalId: String(row.goal_id),
      runId: String(row.run_id),
      gateId: String(row.gate_id),
      actor: String(row.actor),
      candidateSha: String(row.candidate_sha),
      planRevision: Number(row.plan_revision),
      specSha: String(row.spec_sha),
      verificationPlanSha: row.verification_plan_sha ? String(row.verification_plan_sha) : null,
      notes: row.notes ? String(row.notes) : null,
      approvedAt: String(row.approved_at),
    }));
  }

  writeQuarantinePatch(tag: string, patchContent: string): string {
    const dir = path.join(this.stateDir, "quarantine");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sanitizeSegment(tag)}-${Date.now()}.patch`);
    atomicWriteFileSync(file, patchContent);
    return file;
  }
}
