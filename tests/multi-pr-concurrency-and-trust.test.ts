import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject } from "../src/compiler.ts";
import {
  acquireConcurrencySlot,
  atomicWriteFileSync,
  dispatchWithBackpressure,
  lockedAppendLineSync,
  readProviderCooldown,
  withFileLock,
} from "../src/factory/concurrency.ts";
import { runFactoryBatch } from "../src/factory/dispatcher.ts";
import { buildWorkspaceInbox, formatWorkspaceInbox } from "../src/factory/operations.ts";
import { resolveEffectiveAutonomyRung } from "../src/factory/reliability.ts";
import { evaluateTrustCalibration, recordTrustOutcome } from "../src/factory/trust-ledger.ts";
import {
  buildProviderMergeCommand,
  LocalGitVcsAdapter,
  stampVerificationAttestation,
  validateVerificationAttestationForMerge,
} from "../src/factory/vcs/index.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function initGitRepo(dir: string): void {
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.name", "Test User"], dir);
  runGit(["config", "user.email", "test@local"], dir);
  runGit(["add", "-A"], dir);
  runGit(["commit", "-m", "initial commit"], dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Option A: Lean Production Multi-PR Concurrency, Attestation & Closed-Loop Trust", () => {
  test("1. withFileLock enforces mutual exclusion, reclaims expired heartbeat leases, and lockedAppendLineSync prevents TSV header races", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-conc-locks-"));
    tempDirs.push(dir);
    const lockPath = path.join(dir, "test.lock");

    // Seed an expired remote-host lock (proves reclamation uses heartbeat_at + ttl_ms, not PID alone)
    atomicWriteFileSync(
      lockPath,
      JSON.stringify({
        host: "remote-ci-runner-99",
        pid: 12345,
        run_id: "stale-run",
        owner: "crashed-worker",
        acquired_at: 1000,
        heartbeat_at: 1000,
        ttl_ms: 500,
      }),
    );

    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        withFileLock(
          lockPath,
          async () => {
            active++;
            peak = Math.max(peak, active);
            await new Promise((r) => setTimeout(r, 10));
            active--;
          },
          { owner: `worker-${i}`, ttlMs: 5_000, timeoutMs: 5_000, retryDelayMs: 5 },
        ),
      ),
    );
    expect(peak).toBe(1);
    expect(fs.existsSync(lockPath)).toBe(false);

    // 20 rapid locked appends -> exactly 1 header + 20 rows
    const tsvPath = path.join(dir, "runs.tsv");
    const tsvLock = path.join(dir, "tsv.lock");
    for (let i = 0; i < 20; i++) {
      lockedAppendLineSync(tsvPath, "id\tval\n", `row-${i}\t${i}`, tsvLock);
    }
    const lines = fs.readFileSync(tsvPath, "utf8").trim().split("\n");
    expect(lines.length).toBe(21);
    expect(lines[0]).toBe("id\tval");
  });

  test("2. Cross-process slot pool bounds peak concurrency and dispatchWithBackpressure retries 429 with shared cooldown while failing fast on 401", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-conc-slots-"));
    tempDirs.push(stateDir);
    const poolDir = path.join(stateDir, "slots");

    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        const slot = await acquireConcurrencySlot(poolDir, 2, {
          owner: `task-${i}`,
          timeoutMs: 5_000,
          retryDelayMs: 5,
        });
        try {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 15));
        } finally {
          active--;
          slot.release();
        }
      }),
    );
    expect(peak).toBeLessThanOrEqual(2);

    // 429 transient backpressure -> retries with cooldown and recovers
    let attempts = 0;
    const sleeps: number[] = [];
    const recovered = await dispatchWithBackpressure(
      async () => {
        attempts++;
        if (attempts === 1) {
          return {
            ok: false,
            durationMs: 10,
            failureKind: "environment",
            summary: "HTTP 429 Too Many Requests; Retry-After: 0.05",
            error: "HTTP 429 rate limit exceeded",
          };
        }
        return { ok: true, durationMs: 10, summary: "Recovered PASS" };
      },
      { runId: "r-1", role: "implementer", stage: "implementation" },
      {
        stateDir,
        driverId: "claude-cli",
        maxRetries: 2,
        baseDelayMs: 20,
        maxDelayMs: 500,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    expect(recovered.ok).toBe(true);
    expect(recovered.retriesUsed).toBe(1);
    expect(sleeps.length).toBe(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(50);
    // Shared cooldown marker was written for sibling workers
    expect(readProviderCooldown(stateDir, "claude-cli", Date.now() - 10_000)).not.toBeNull();

    // 401 Unauthorized -> NEVER retried
    let authAttempts = 0;
    const authFail = await dispatchWithBackpressure(
      async () => {
        authAttempts++;
        return {
          ok: false,
          durationMs: 5,
          failureKind: "environment",
          summary: "HTTP 401 Unauthorized: invalid_api_key",
          error: "HTTP 401 Unauthorized",
        };
      },
      { runId: "r-2", role: "implementer", stage: "implementation" },
      { stateDir, driverId: "codex-cli", maxRetries: 3, baseDelayMs: 10, sleep: async () => {} },
    );
    expect(authFail.ok).toBe(false);
    expect(authAttempts).toBe(1);
    expect(authFail.retriesUsed).toBe(0);
  });

  test("3. Whole-run initiative worktrees + runFactoryBatch execute 4 concurrent local-git PRs safely with unique PR-1..PR-4 and clean main checkout", async () => {
    const dir = createTempStarterRepo("sdd-conc-batch-");
    tempDirs.push(dir);
    const baseProj = loadProject(dir);
    baseProj.config.factory = {
      ...baseProj.config.factory,
      worktree_isolation: true,
      vcs: { provider: "local-git", base_branch: "main", auto_merge_on_approve: true },
      concurrency: {
        initiative_worktree: true,
        max_concurrent_initiatives: 2,
      },
    };
    fs.writeFileSync(path.join(dir, ".sdd/config.yaml"), Bun.YAML.stringify(baseProj.config, null, 2), "utf8");
    initGitRepo(dir);

    const initIds = ["feat-alpha", "feat-beta", "feat-gamma", "feat-delta"];
    for (const id of initIds) {
      initInitiative(dir, { id, title: `Initiative ${id}` });
      const p = loadProject(dir, { initiativeId: id });
      p.context.stage.current = "implementation";
      p.context.stage.status = "in_progress";
      p.context.gates.gate_1_discovery = { mode: "auto", status: "approved" };
      p.context.gates.gate_2_requirements = { mode: "auto", status: "approved" };
      p.context.gates.gate_3_spec = { mode: "auto", status: "approved" };
      p.context.gates.gate_4_plan = { mode: "auto", status: "approved" };
      p.context.gates.gate_5_review = { mode: "auto", status: "approved" };
      p.context.gates.gate_6_promote = { mode: "auto", status: "approved" };
      p.context.checks.discovery = { status: "pass", ran_at: new Date().toISOString() };
      p.context.checks.requirements = { status: "pass", ran_at: new Date().toISOString() };
      p.context.checks.specification = { status: "pass", ran_at: new Date().toISOString() };
      p.context.checks.planning = { status: "pass", ran_at: new Date().toISOString() };
      p.context.tasks = [
        {
          id: "T-01",
          title: `Implement ${id}`,
          slice_type: "vertical_slice",
          seam: id,
          status: "pending",
          blocked_by: [],
          output_paths: [`src/${id}.ts`],
          acceptance_criteria: ["ok"],
          spec_refs: ["REQ-01"],
        },
      ];
      fs.writeFileSync(path.join(dir, p.contextPath), Bun.YAML.stringify(p.context, null, 2), "utf8");
    }

    const batch = await runFactoryBatch(
      initIds.map((initiativeId) => ({ rootDir: dir, initiativeId })),
      {
        driverId: "mock",
        autonomous: true,
        vcsProvider: "local-git",
        enforceStageGatekeepers: false,
        verifyOutputFilesOnDisk: false,
        maxConcurrentInitiatives: 2,
        mockHandler: (brief) => {
          if (brief.role === "implementer" && brief.outputPaths?.[0]) {
            const outFull = path.join(brief.cwd, brief.outputPaths[0]);
            fs.mkdirSync(path.dirname(outFull), { recursive: true });
            fs.writeFileSync(outFull, `export const name = ${JSON.stringify(brief.outputPaths[0])};\n`, "utf8");
          }
          return { ok: true, summary: "PASS", durationMs: 10, issues: [] };
        },
      },
    );

    expect(batch.total).toBe(4);
    expect(batch.peakActiveInitiatives).toBeLessThanOrEqual(2);
    if (batch.counts.DONE !== 4) {
      throw new Error(`Batch outcomes: ${JSON.stringify(batch.outcomes.map((o) => ({ id: o.initiativeId, status: o.status, err: o.error, blocked: o.result?.blockedReason })))}`);
    }
    expect(batch.counts.DONE).toBe(4);

    // Primary checkout stayed on `main` and contains all 4 merged files
    expect(runGit(["branch", "--show-current"], dir)).toBe("main");
    for (const id of initIds) {
      expect(fs.existsSync(path.join(dir, `src/${id}.ts`))).toBe(true);
    }

    // All 4 PRs allocated strictly unique PR IDs
    const prIds = batch.outcomes.map((o) => o.result?.pullRequest?.id).filter(Boolean);
    expect(new Set(prIds).size).toBe(4);

    // Trust ledger recorded 4 merged outcomes cleanly
    const cal = evaluateTrustCalibration(dir);
    expect(cal.windowMerges).toBe(4);
    expect(cal.shouldDemote).toBe(false);
  }, 60_000);

  test("4. Head-bound verification attestation rejects stale commits, NO_UNDO blocks autonomous auto-merge, and provider-native merge queue commands match GitHub/GitLab", () => {
    expect(
      buildProviderMergeCommand("github", "sdd/feat-1", {
        provider: "github",
        merge_strategy: "squash",
        merge_queue: { mode: "provider-native" },
      }),
    ).toEqual(["gh", "pr", "merge", "sdd/feat-1", "--squash", "--auto"]);

    expect(
      buildProviderMergeCommand("gitlab", "sdd/feat-1", {
        provider: "gitlab",
        merge_queue: { mode: "provider-native" },
      }),
    ).toEqual(["glab", "mr", "merge", "sdd/feat-1", "--auto-merge=true", "--yes"]);

    const dir = createTempStarterRepo("sdd-conc-att-");
    tempDirs.push(dir);
    initGitRepo(dir);

    const vcs = new LocalGitVcsAdapter({ provider: "local-git", base_branch: "main" });
    let pr = vcs.ensureChangePr({ rootDir: dir, initiativeId: "ddl-change", title: "DDL change" });
    fs.mkdirSync(path.join(dir, "migrations"), { recursive: true });
    fs.writeFileSync(path.join(dir, "migrations/001.sql"), "CREATE TABLE t(id INT);\n", "utf8");
    vcs.commitStage({ rootDir: dir, pr, stage: "impl", message: "add migration" });
    const verifiedHead = runGit(["rev-parse", pr.branch], dir);
    const baseSha = runGit(["rev-parse", "main"], dir);

    // Stamp PASS attestation with NO_UNDO tier
    pr = stampVerificationAttestation(
      dir,
      pr,
      {
        head_sha: verifiedHead,
        base_sha: baseSha,
        verified_at: new Date().toISOString(),
        verifier_driver: "codex-cli",
        verdict: "PASS",
        undo_tier: "NO_UNDO",
        checks: ["review"],
      },
      vcs.config,
    );

    // Autonomous actor CANNOT auto-merge a NO_UNDO diff without human Gate 6 approval
    const autoCheck = validateVerificationAttestationForMerge(dir, pr, { actor: "autonomous:factory" });
    expect(autoCheck.ok).toBe(false);
    expect(autoCheck.reason).toContain("NO_UNDO");

    // Human Gate 6 approval satisfies the NO_UNDO guard
    pr = vcs.recordApproval({ rootDir: dir, pr, gateId: "gate_6_promote", actor: "oleh-human" });
    expect(validateVerificationAttestationForMerge(dir, pr, { actor: "autonomous:factory" }).ok).toBe(true);

    // Adding a post-verification commit invalidates the head-bound attestation (fail closed!)
    fs.writeFileSync(path.join(dir, "migrations/002.sql"), "DROP TABLE t;\n", "utf8");
    vcs.commitStage({ rootDir: dir, pr, stage: "post-verify-sneak", message: "unverified edit" });
    const staleCheck = validateVerificationAttestationForMerge(dir, pr, { actor: "oleh-human" });
    expect(staleCheck.ok).toBe(false);
    expect(staleCheck.reason).toContain("stale");
  });

  test("5. Closed-loop trust ledger auto-demotes autopilot/full-autopilot -> draft on revert, surfaces morning digest in factory inbox, and compiles Kestra/Symphony concurrency", () => {
    const dir = createTempStarterRepo("sdd-conc-trust-");
    tempDirs.push(dir);
    const proj = loadProject(dir);
    proj.config.stack = { ...proj.config.stack, factory: "headless" };
    proj.config.factory = {
      ...proj.config.factory,
      runner: ["kestra", "symphony"],
      concurrency: {
        max_concurrent_initiatives: 5,
        kestra_max_concurrent: 4,
        rate_limit_max_delay_ms: 45_000,
      },
      trust_calibration: {
        enabled: true,
        window_size: 10,
        max_revert_rate: 0.05,
        demote_on_no_undo_revert: true,
      },
    };
    fs.writeFileSync(path.join(dir, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    // Verify Kestra + Symphony concurrency projection compilation
    const compiled = compileProject({ rootDir: dir });
    expect(compiled.ok).toBe(true);
    const kestraYaml = fs.readFileSync(path.join(dir, ".kestra/sdd-factory.yaml"), "utf8");
    expect(kestraYaml).toContain("concurrency:\n  limit: 4\n  behavior: QUEUE");
    const symphonyMd = fs.readFileSync(path.join(dir, "WORKFLOW.md"), "utf8");
    expect(symphonyMd).toContain("max_concurrent_agents: 5");
    expect(symphonyMd).toContain("max_retry_backoff_ms: 45000");

    // Clean merges keep full-autopilot active
    recordTrustOutcome(dir, { initiative_id: "i-1", pr_id: "PR-1", outcome: "merged", undo_tier: "ONE_CLICK_UNDO" });
    recordTrustOutcome(dir, { initiative_id: "i-2", pr_id: "PR-2", outcome: "merged", undo_tier: "CLEANUP_UNDO" });
    const reloadedClean = loadProject(dir);
    expect(resolveEffectiveAutonomyRung(dir, reloadedClean, "full-autopilot").effective).toBe("full-autopilot");

    // Recording 1 revert pushes revert rate to 33% (> 5%) -> auto-demotes BOTH autopilot & full-autopilot to draft!
    recordTrustOutcome(dir, {
      initiative_id: "i-3",
      pr_id: "PR-3",
      outcome: "reverted",
      undo_tier: "NO_UNDO",
      note: "bad schema change",
    });
    const demotedFull = resolveEffectiveAutonomyRung(dir, reloadedClean, "full-autopilot");
    expect(demotedFull.effective).toBe("draft");
    expect(demotedFull.steppedDownReason).toContain("trust_demotion");
    const demotedAuto = resolveEffectiveAutonomyRung(dir, reloadedClean, "autopilot");
    expect(demotedAuto.effective).toBe("draft");

    // Morning inbox surfaces the overnight outcomes & auto-demotion badge
    const inbox = buildWorkspaceInbox(dir);
    const formatted = formatWorkspaceInbox(inbox);
    expect(formatted).toContain("OVERNIGHT OUTCOMES & TRUST CALIBRATION");
    expect(formatted).toContain("AUTO-DEMOTED -> draft");
    expect(formatted).toContain("REVERTED PR-3");
  });
});
