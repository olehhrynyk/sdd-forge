import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeTaskWaves, discoverProjects, listInitiatives, loadProject } from "../loader.ts";
import { acquireConcurrencySlot, resolveRepoStateDir } from "./concurrency.ts";
import { computeStageArtifactSha } from "./reliability.ts";
import {
  cancelSupervisedFactoryRun,
  listSupervisedRuns,
  requestPauseFactoryRun,
  startSupervisedFactoryRun,
  type SupervisedRunRecord,
} from "./run-supervisor.ts";
import { approveGate, GateDecisionError, KNOWN_GATE_IDS, rejectGate } from "./state-machine.ts";
import { redactSensitiveText } from "./ui-model.ts";
import { listPullRequests } from "./vcs/index.ts";

export interface UiActionHttpResult {
  status: number;
  body: Record<string, unknown>;
}

const MAX_ACTION_BODY_BYTES = 16 * 1024;
const MAX_INSPECT_CHARS = 24_000;

function currentUiActor(): string {
  try {
    return `ui:${os.userInfo().username || "local"}`;
  } catch {
    return "ui:local";
  }
}

function appendUiActionAudit(workspaceRoot: string, entry: Record<string, unknown>): void {
  try {
    const auditFile = path.join(path.resolve(workspaceRoot), ".sdd/audit/ui-actions.jsonl");
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    fs.appendFileSync(
      auditFile,
      JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + "\n",
      "utf8",
    );
  } catch {
    // Audit logging failure must not crash the UI server
  }
}

function resolveAllowedProject(
  workspaceRoot: string,
  projectId?: string,
): { id: string; relPath: string; rootDir: string } | null {
  const absWorkspace = path.resolve(workspaceRoot);
  const discovered = discoverProjects(absWorkspace);
  if (!discovered.length) return null;
  const hit = !projectId
    ? discovered[0]!
    : discovered.find((p) => p.id === projectId || p.relPath === projectId);
  if (!hit) return null;
  return {
    id: hit.id,
    relPath: hit.relPath,
    rootDir: path.resolve(absWorkspace, hit.relPath),
  };
}

/**
 * Resolves a requested `initiativeId` against the project's discovered initiatives:
 * - Primary (non-sharded) initiatives living in `.sdd/context.yaml` return `undefined`
 *   so `loadProject` / `approveGate` / `factory run` target `.sdd/context.yaml`.
 * - Sharded initiatives living in `.sdd/initiatives/<id>/context.yaml` return `<id>`.
 */
function resolveShardedInitiativeId(
  projectRoot: string,
  requestedInitiativeId?: string,
): { ok: true; shardedId: string | undefined } | { ok: false; error: string } {
  if (!requestedInitiativeId) return { ok: true, shardedId: undefined };
  const inits = listInitiatives(projectRoot);
  const hit = inits.find((i) => i.id === requestedInitiativeId);
  if (hit) {
    return { ok: true, shardedId: hit.sharded ? hit.id : undefined };
  }
  return {
    ok: false,
    error: `Initiative '${requestedInitiativeId}' not found in project '${path.basename(projectRoot)}'`,
  };
}

/**
 * Reads and validates a bounded JSON request body (<= 16 KB, strict JSON object).
 */
export async function parseBoundedJsonBody(
  req: Request,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.includes("application/json")) {
    return { ok: false, status: 415, error: "Content-Type must be application/json" };
  }
  const cl = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(cl) && cl > MAX_ACTION_BODY_BYTES) {
    return { ok: false, status: 413, error: `Request body exceeds ${MAX_ACTION_BODY_BYTES} byte limit` };
  }
  let text = "";
  try {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > MAX_ACTION_BODY_BYTES) {
      return { ok: false, status: 413, error: `Request body exceeds ${MAX_ACTION_BODY_BYTES} byte limit` };
    }
    text = new TextDecoder("utf-8").decode(buf);
  } catch {
    return { ok: false, status: 400, error: "Failed to read request body" };
  }
  if (!text.trim()) return { ok: true, data: {} };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Request body must be a JSON object" };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: "Malformed JSON body" };
  }
}

/**
 * Handles compare-and-swap Gate Approve / Reject decisions under the per-repo writer lock.
 */
export async function handleGateDecisionAction(
  workspaceRoot: string,
  gateId: string,
  payload: Record<string, unknown>,
): Promise<UiActionHttpResult> {
  if (!KNOWN_GATE_IDS.has(gateId)) {
    return { status: 400, body: { error: `Unknown gate '${gateId}'`, code: "UNKNOWN_GATE" } };
  }

  const decision = String(payload.decision ?? "").toLowerCase();
  if (decision !== "approve" && decision !== "reject") {
    return { status: 400, body: { error: "Field 'decision' must be 'approve' or 'reject'" } };
  }

  const expectedArtifactSha = typeof payload.expectedArtifactSha === "string" ? payload.expectedArtifactSha.trim() : "";
  if (!expectedArtifactSha) {
    return {
      status: 400,
      body: { error: "Field 'expectedArtifactSha' is required for compare-and-swap gate decisions" },
    };
  }

  const projectId = typeof payload.projectId === "string" ? payload.projectId.trim() : undefined;
  const initiativeId = typeof payload.initiativeId === "string" ? payload.initiativeId.trim() || undefined : undefined;
  const role = typeof payload.role === "string" ? payload.role.trim() || undefined : undefined;
  const notesOrReason = String(payload.reason ?? payload.notes ?? "").trim();

  if (decision === "reject" && !notesOrReason) {
    return { status: 400, body: { error: "Rejecting a gate requires a non-empty 'reason'" } };
  }

  // Gate 6 promotion requires explicit typed confirmation (`confirmGate6: true`)
  if (gateId === "gate_6_promote" && decision === "approve" && payload.confirmGate6 !== true) {
    return {
      status: 400,
      body: { error: "Approving gate_6_promote requires explicit confirmation (confirmGate6: true)" },
    };
  }

  const proj = resolveAllowedProject(workspaceRoot, projectId);
  if (!proj) {
    return { status: 404, body: { error: `Project '${projectId ?? "default"}' not found in workspace` } };
  }
  const initRes = resolveShardedInitiativeId(proj.rootDir, initiativeId);
  if (!initRes.ok) {
    return { status: 404, body: { error: initRes.error } };
  }
  const shardedInitId = initRes.shardedId;

  const actor = currentUiActor();
  let slot;
  try {
    slot = await acquireConcurrencySlot(path.join(resolveRepoStateDir(proj.rootDir), "ui-gate-lock"), 1, {
      owner: actor,
      timeoutMs: 3_000,
    });
  } catch {
    return {
      status: 409,
      body: { error: "Repository is currently locked by another Factory writer; retry shortly." },
    };
  }

  try {
    const ctx =
      decision === "approve"
        ? approveGate(
            proj.rootDir,
            gateId,
            actor,
            notesOrReason || "Approved via SDD Forge Control Plane UI",
            shardedInitId,
            { expectedArtifactSha, strictKnownGate: true, role },
          )
        : rejectGate(proj.rootDir, gateId, actor, notesOrReason, shardedInitId, {
            expectedArtifactSha,
            strictKnownGate: true,
            role,
          });

    appendUiActionAudit(workspaceRoot, {
      action: `gate:${decision}`,
      actor,
      projectId: proj.id,
      initiativeId: initiativeId ?? ctx.initiative.id,
      gateId,
      role: role ?? "all",
      artifactSha: ctx.gates[gateId]?.artifact_sha,
      notes: notesOrReason.slice(0, 200),
    });

    return {
      status: 200,
      body: {
        ok: true,
        projectId: proj.id,
        initiativeId: initiativeId ?? ctx.initiative.id,
        gateId,
        decision,
        gateStatus: ctx.gates[gateId]?.status,
        artifactSha: ctx.gates[gateId]?.artifact_sha,
        actor,
      },
    };
  } catch (err) {
    if (err instanceof GateDecisionError) {
      const httpStatus = err.code === "ARTIFACT_DRIFT" ? 409 : 400;
      return {
        status: httpStatus,
        body: {
          error: err.message,
          code: err.code,
          expectedSha: err.expectedSha,
          actualSha: err.actualSha,
        },
      };
    }
    return {
      status: 500,
      body: { error: err instanceof Error ? err.message : String(err) },
    };
  } finally {
    slot.release();
  }
}

/**
 * Handles supervised Factory run lifecycle commands (start, resume, pause, cancel).
 */
export async function handleRunLifecycleAction(
  workspaceRoot: string,
  action: "start" | "resume" | "pause" | "cancel",
  payload: Record<string, unknown>,
  opts?: {
    runId?: string;
    spawnOverride?: (args: string[], cwd: string) => { pid: number; exited: Promise<number> };
  },
): Promise<UiActionHttpResult> {
  const actor = currentUiActor();

  if (action === "cancel") {
    const runId = (opts?.runId ?? String(payload.runId ?? "")).trim();
    if (!runId) return { status: 400, body: { error: "Missing runId" } };
    if (payload.confirmCancel !== true) {
      return { status: 400, body: { error: "Cancelling a run requires explicit confirmation (confirmCancel: true)" } };
    }
    const res = await cancelSupervisedFactoryRun(workspaceRoot, runId);
    if (!res.cancelled) {
      return { status: 404, body: { error: `Supervised run '${runId}' not found` } };
    }
    appendUiActionAudit(workspaceRoot, { action: "run:cancel", actor, runId });
    return { status: 202, body: { ok: true, runId, status: "cancelled", record: res.record } };
  }

  const projectId = typeof payload.projectId === "string" ? payload.projectId.trim() : undefined;
  const initiativeId = typeof payload.initiativeId === "string" ? payload.initiativeId.trim() || undefined : undefined;
  const proj = resolveAllowedProject(workspaceRoot, projectId);
  if (!proj) {
    return { status: 404, body: { error: `Project '${projectId ?? "default"}' not found in workspace` } };
  }
  const initRes = resolveShardedInitiativeId(proj.rootDir, initiativeId);
  if (!initRes.ok) {
    return { status: 404, body: { error: initRes.error } };
  }
  const shardedInitId = initRes.shardedId;

  if (action === "pause") {
    const flag = requestPauseFactoryRun(proj.rootDir, shardedInitId, actor);
    appendUiActionAudit(workspaceRoot, {
      action: "run:pause",
      actor,
      projectId: proj.id,
      initiativeId: initiativeId ?? "default",
      flag,
    });
    return {
      status: 202,
      body: {
        ok: true,
        projectId: proj.id,
        initiativeId: initiativeId ?? "default",
        status: "pause_requested",
        message: "Cooperative pause requested; orchestrator will pause cleanly at the next stage/wave boundary.",
      },
    };
  }

  const preset = typeof payload.preset === "string" ? payload.preset.trim() || undefined : undefined;
  const maxCostUsd =
    typeof payload.maxCostUsd === "number" && Number.isFinite(payload.maxCostUsd) ? payload.maxCostUsd : undefined;

  try {
    const record: SupervisedRunRecord = startSupervisedFactoryRun({
      workspaceRoot,
      projectId: proj.id,
      projectRoot: proj.rootDir,
      initiativeId: shardedInitId,
      command: action === "resume" ? "resume" : "run",
      preset,
      maxCostUsd,
      actor,
      spawnOverride: opts?.spawnOverride,
    });
    appendUiActionAudit(workspaceRoot, {
      action: `run:${action}`,
      actor,
      projectId: proj.id,
      initiativeId: initiativeId ?? "default",
      runId: record.runId,
      pid: record.pid,
      preset,
    });
    return {
      status: 202,
      body: { ok: true, run: record },
    };
  } catch (err) {
    return {
      status: 409,
      body: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

/**
 * Read-only inspector endpoints for DAG waves, Spec/Design, Git Diff, PRs, and Gate Manifests.
 */
export function buildInspectorPayload(
  workspaceRoot: string,
  kind: "dag" | "spec" | "diff" | "pr" | "gates" | "runs",
  opts?: { projectId?: string; initiativeId?: string },
): UiActionHttpResult {
  if (kind === "runs") {
    return {
      status: 200,
      body: { runs: listSupervisedRuns(workspaceRoot) },
    };
  }

  const proj = resolveAllowedProject(workspaceRoot, opts?.projectId);
  if (!proj) {
    return { status: 404, body: { error: `Project '${opts?.projectId ?? "default"}' not found` } };
  }
  const initRes = resolveShardedInitiativeId(proj.rootDir, opts?.initiativeId);
  if (!initRes.ok) {
    return { status: 404, body: { error: initRes.error } };
  }

  let loaded;
  try {
    loaded = loadProject(proj.rootDir, { initiativeId: initRes.shardedId });
  } catch (err) {
    return {
      status: 404,
      body: { error: err instanceof Error ? err.message : String(err) },
    };
  }

  if (kind === "dag") {
    const tasks = loaded.context.tasks ?? [];
    const dagPlan = computeTaskWaves(tasks);
    const waves = dagPlan.waves.map((wave, waveIndex) => ({
      waveIndex: waveIndex + 1,
      tasks: wave.map((t) => ({
        id: t.id,
        title: redactSensitiveText(t.title, 120),
        status: t.status,
        seam: t.seam ?? "",
        blockedBy: t.blocked_by ?? [],
        outputPaths: (t.output_paths ?? []).slice(0, 12),
      })),
    }));
    const edges: Array<{ from: string; to: string }> = [];
    for (const t of tasks) {
      for (const dep of t.blocked_by ?? []) {
        edges.push({ from: dep, to: t.id });
      }
    }
    return {
      status: 200,
      body: {
        projectId: proj.id,
        initiativeId: loaded.context.initiative.id,
        stage: loaded.context.stage.current,
        stageStatus: loaded.context.stage.status,
        waves,
        edges,
      },
    };
  }

  if (kind === "gates") {
    const formatAgeLabel = (ms: number): string => {
      if (ms < 60_000) return "<1m";
      const totalMins = Math.floor(ms / 60_000);
      const days = Math.floor(totalMins / (60 * 24));
      const hours = Math.floor((totalMins % (60 * 24)) / 60);
      const mins = totalMins % 60;
      if (days > 0) return `${days}d ${hours}h`;
      if (hours > 0) return `${hours}h ${mins}m`;
      return `${mins}m`;
    };
    const nowMs = Date.now();
    const stageUpdatedMs = Date.parse(loaded.context.stage.updated_at ?? "");
    const gates = [...KNOWN_GATE_IDS].map((gateId) => {
      const g = loaded.context.gates[gateId];
      const currentArtifactSha = computeStageArtifactSha(proj.rootDir, loaded, gateId);
      const recordedSha = g?.artifact_sha ?? null;
      const status = g?.status ?? "pending";
      const lastSignedMs = (g?.approvers ?? [])
        .map((a) => Date.parse(a.signed_at ?? ""))
        .filter((v) => Number.isFinite(v))
        .sort((a, b) => b - a)[0];
      const refMs =
        status === "rejected" && Number.isFinite(lastSignedMs)
          ? lastSignedMs
          : Number.isFinite(stageUpdatedMs)
            ? stageUpdatedMs
            : NaN;
      const pendingAgeMs =
        (status === "pending" || status === "rejected") && Number.isFinite(refMs)
          ? Math.max(0, nowMs - refMs)
          : null;
      return {
        gateId,
        mode: g?.mode ?? "human",
        status,
        currentArtifactSha,
        recordedArtifactSha: recordedSha,
        drifted: Boolean(recordedSha && recordedSha !== currentArtifactSha),
        pendingAgeMs,
        pendingAgeLabel: pendingAgeMs !== null ? formatAgeLabel(pendingAgeMs) : null,
        invalidatedReason: g?.invalidated_reason ? redactSensitiveText(g.invalidated_reason, 220) : null,
        approvers: (g?.approvers ?? []).map((a) => ({
          role: a.role,
          actor: a.actor ?? null,
          status: a.status,
          signedAt: a.signed_at ?? null,
          notes: a.notes ? redactSensitiveText(a.notes, 200) : null,
        })),
      };
    });
    return {
      status: 200,
      body: {
        projectId: proj.id,
        initiativeId: loaded.context.initiative.id,
        stage: loaded.context.stage.current,
        gates,
      },
    };
  }

  if (kind === "spec") {
    const specText = redactSensitiveText(loaded.specMd ?? "", MAX_INSPECT_CHARS);
    const designText = redactSensitiveText(loaded.designMd ?? "", MAX_INSPECT_CHARS);
    return {
      status: 200,
      body: {
        projectId: proj.id,
        initiativeId: loaded.context.initiative.id,
        specPath: loaded.context.artifacts?.spec_path ?? null,
        designPath: loaded.context.artifacts?.design_path ?? null,
        specMd: specText,
        designMd: designText,
      },
    };
  }

  if (kind === "diff") {
    let diffStat = "";
    let diffText = "";
    try {
      const statProc = Bun.spawnSync(["git", "diff", "--stat"], { cwd: proj.rootDir, stdout: "pipe", stderr: "pipe" });
      if (statProc.exitCode === 0) {
        diffStat = new TextDecoder().decode(statProc.stdout).trim();
      }
      const diffProc = Bun.spawnSync(["git", "diff", "--no-color"], {
        cwd: proj.rootDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (diffProc.exitCode === 0) {
        diffText = new TextDecoder().decode(diffProc.stdout);
      }
    } catch {
      // Non-git workspace
    }
    return {
      status: 200,
      body: {
        projectId: proj.id,
        initiativeId: loaded.context.initiative.id,
        diffStat: redactSensitiveText(diffStat, 4_000),
        diff: redactSensitiveText(diffText, MAX_INSPECT_CHARS),
      },
    };
  }

  // kind === "pr"
  const prs = listPullRequests(proj.rootDir).slice(0, 15).map((pr) => ({
    id: pr.id,
    title: redactSensitiveText(pr.title, 160),
    status: pr.status,
    branch: pr.branch,
    baseBranch: pr.baseBranch,
    url: pr.url ?? null,
    updatedAt: pr.updatedAt,
    comments: (pr.comments ?? []).slice(-10).map((c) => ({
      author: c.author,
      stage: c.stage,
      verdict: c.verdict,
      body: redactSensitiveText(c.body, 400),
    })),
  }));
  return {
    status: 200,
    body: {
      projectId: proj.id,
      initiativeId: loaded.context.initiative.id,
      pullRequests: prs,
    },
  };
}
