import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { findFlagProblems, readGoalFlags } from "../src/cli-flags.ts";
import { describeApprovalEnds } from "../src/goal/plan-report.ts";
import { readGoalStoreSnapshot } from "../src/goal/readonly-store.ts";
import { buildEscalationDossier } from "../src/goal/root-cause.ts";
import { initGoalScaffold, loadGoalSpecOnly, MAX_APPROVAL_TTL_HOURS } from "../src/goal/spec.ts";
import { type ApprovalQuery, GoalStore, hasExpired } from "../src/goal/store.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/** How long an approval counts. What the coordinator does with one that has ended is in the tests of the two ways to deliver. */

const GOAL = "g";
const RUN = "run-1";
const HOUR = 3_600_000;
const START = Date.parse("2026-12-01T08:00:00.000Z");
let dir: string;
let previousStateDir: string | undefined;
let clock = START;
const now = () => new Date(clock);
const projectId = () => loadProject(dir).config.project.id;

beforeEach(() => {
  clock = START;
  dir = fs.realpathSync(createTempStarterRepo("sdd-approval-ttl-"));
  previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(dir, ".state");
});
afterEach(() => {
  if (previousStateDir === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousStateDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

function inStore<T>(work: (store: GoalStore) => T): T {
  const store = new GoalStore(dir, projectId(), GOAL, now);
  try {
    return work(store);
  } finally {
    store.close();
  }
}
const about: ApprovalQuery = { goalId: GOAL, runId: RUN, gateId: "gate_open_pr", candidateSha: "c".repeat(40), planRevision: 1, specSha: "spec", verificationPlanSha: "checks" };

describe("The store", () => {
  test("an approval counts until its time, not at it, and one without a time has no end", () => {
    inStore((store) => {
      const saved = store.recordApproval({ ...about, actor: "lead", ttlHours: 24 });
      expect(saved).toMatchObject({ approvedAt: "2026-12-01T08:00:00.000Z", expiresAt: "2026-12-02T08:00:00.000Z" });
      expect(store.listApprovals(GOAL)).toEqual([saved]);
      clock = START + 24 * HOUR - 1;
      expect([store.hasCurrentApproval(about)?.id, store.expiredApproval(about)]).toEqual([saved.id, null]);
      clock++;
      expect([store.hasCurrentApproval(about), store.expiredApproval(about)?.id]).toEqual([null, saved.id]);
      const other = { ...about, gateId: "gate_6_promote" };
      expect([store.hasCurrentApproval(other), store.expiredApproval(other)]).toEqual([null, null]);
      expect(store.recordApproval({ ...other, actor: "lead" }).expiresAt).toBeNull();
      clock = START + 100_000 * HOUR;
      expect(store.hasCurrentApproval(other)).not.toBeNull();
    });
  });

  test("the newest approval counts: an older one without an end does not come back when it is over", () => {
    inStore((store) => {
      store.recordApproval({ ...about, actor: "first" });
      store.recordApproval({ ...about, actor: "second", ttlHours: 1 });
      expect(store.hasCurrentApproval(about)?.actor).toBe("second");
      clock += 2 * HOUR;
      expect(store.hasCurrentApproval(about)).toBeNull();
      store.recordApproval({ ...about, actor: "third", ttlHours: 1 });
      expect(store.hasCurrentApproval(about)?.actor).toBe("third");
    });
  });

  test("a time that cannot be read is over, and a wrong number of hours is refused", () => {
    expect([null, undefined, "", "soon", "-9999", "2027-02-30T00:00:00.000Z", "2026-12-01T08:00:00+00:00", "2026-12-01T08:00:00.001Z"].map((expiresAt) => hasExpired({ expiresAt }, now()))).toEqual([false, false, true, true, true, true, true, false]);
    inStore((store) => {
      for (const ttlHours of [0, -1, 1.5, Number.NaN, MAX_APPROVAL_TTL_HOURS + 1]) expect(() => store.recordApproval({ ...about, actor: "lead", ttlHours })).toThrow("whole number of hours");
      expect(store.listApprovals(GOAL)).toEqual([]);
      store.recordApproval({ ...about, actor: "lead", ttlHours: 1 });
      for (const malformed of ["", "soon", "-9999", "2027-02-30T00:00:00.000Z"]) {
        const db = new Database(store.dbPath);
        db.query("UPDATE approvals SET expires_at = ?").run(malformed);
        db.close();
        expect(store.listApprovals(GOAL)[0].expiresAt).toBe(malformed);
        expect(store.hasCurrentApproval(about)).toBeNull();
        expect(store.expiredApproval(about)).not.toBeNull();
      }
    });
  });

  test("migrated v9 approvals without expires_at still obey policy.approval_ttl_hours ceiling", () => {
    inStore((store) => {
      // Simulate a migrated v9 row with expires_at = NULL while goal.yaml has policy.approval_ttl_hours = 1
      const saved = store.recordApproval({ ...about, actor: "lead" });
      expect(saved.expiresAt).toBeNull();
      const queryWithPolicy: ApprovalQuery = { ...about, maxTtlHours: 1 };
      clock = START + HOUR - 1;
      expect(store.hasCurrentApproval(queryWithPolicy)?.id).toBe(saved.id);
      clock = START + 48 * HOUR;
      expect(store.hasCurrentApproval(queryWithPolicy)).toBeNull();
      expect(store.expiredApproval(queryWithPolicy)?.id).toBe(saved.id);
    });
  });
});

describe("What a person sets and sees", () => {
  test("policy.approval_ttl_hours is a whole number of hours, and malformed policy is rejected", () => {
    initGoalScaffold(dir, { id: GOAL, title: "t", goal: "g", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "human_signoff" }] });
    const file = path.join(dir, ".sdd/goals", GOAL, "goal.yaml");
    const raw = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { policy?: object };
    const policyOf = (hours: unknown) => {
      fs.writeFileSync(file, Bun.YAML.stringify({ ...raw, policy: { ...raw.policy, approval_ttl_hours: hours } }, null, 2));
      return loadGoalSpecOnly(dir, GOAL).spec.policy?.approval_ttl_hours;
    };
    expect([1, MAX_APPROVAL_TTL_HOURS].map(policyOf)).toEqual([1, MAX_APPROVAL_TTL_HOURS]);
    for (const wrong of [0, 1.5, "24", null, true, MAX_APPROVAL_TTL_HOURS + 1]) expect(() => policyOf(wrong)).toThrow("policy.approval_ttl_hours must be a whole number from 1 to 8760");
    for (const badPolicy of [[{ approval_ttl_hours: 1 }], null, "24", 123, true]) {
      fs.writeFileSync(file, Bun.YAML.stringify({ ...raw, policy: badPolicy }, null, 2));
      expect(() => loadGoalSpecOnly(dir, GOAL)).toThrow("policy must be a YAML mapping");
    }
  });

  test("CLI rejects --expires-in on whitespace-padded unsupported gates before dispatch", () => {
    initGoalScaffold(dir, { id: GOAL, title: "t", goal: "g", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "human_signoff" }] });
    for (const gate of [" gate_plan ", " gate_oss_adoption ", " outcome:OUT-A ", " gate_group_oversize "]) {
      const proc = runCommand([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal", "approve", "--id", GOAL, "--gate", gate, "--expires-in", "1", "--root", dir], {
        cwd: dir,
        env: { ...process.env, NO_COLOR: "1" },
      });
      expect(proc.exitCode).toBe(1);
      expect(proc.stderr.toString()).toContain("--expires-in is part of an approval that lets a candidate leave");
    }
  });

  test("--expires-in is read exactly", () => {
    expect(readGoalFlags({ "expires-in": "24" }).expiresInHours).toBe(24);
    for (const wrong of ["0", "1.5", "24h", "-1", "8761", ""]) expect(findFlagProblems("goal", { "expires-in": wrong }).join()).toContain("Invalid --expires-in");
    expect(findFlagProblems("goal", { "expires-in": true })).toEqual(["Option '--expires-in' needs a value."]);
  });

  test("status says until when, and the dossier asks again once it is over", () => {
    const base = { candidateSha: about.candidateSha, verifiedBaseSha: "b".repeat(40) };
    inStore((store) => {
      const at = now().toISOString();
      store.upsertRun({
        goalId: GOAL, runId: RUN, specSha: "spec", verificationPlanSha: "checks", planRevision: 1, baseBranch: "main", baseSha: base.verifiedBaseSha, candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null,
        initiativeId: "goal-g", worktreeDir: null, branchName: null, status: "WAITING_FOR_HUMAN", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 10, problemCode: null, problemDetail: null,
        deliveryMode: "mode_a_prs", createdAt: at, updatedAt: at,
      });
      store.upsertGroup({ runId: RUN, planRevision: 1, groupId: "a", groupHash: "h", engine: "direct-fix", initiativeId: "i", status: "completed", baseSha: null, headSha: null, treeSha: null, repairsUsed: 0, deliveryPhase: "verified_ready", ...base });
      store.recordApproval({ ...about, ...base, groupId: "a", actor: "lead" });
      store.recordApproval({ ...about, ...base, groupId: "a", actor: "lead", ttlHours: 24 });
    });
    const seen = (hours: number) => {
      const at = new Date(START + hours * HOUR);
      const snapshot = readGoalStoreSnapshot(dir, projectId(), GOAL);
      if (!snapshot.ok) throw new Error(snapshot.reason);
      return { lines: describeApprovalEnds(snapshot.approvals, at), next: buildEscalationDossier({ rootDir: dir, projectId: projectId(), goalId: GOAL, now: at }).nextCommands };
    };
    const line = (word: string) => [`  approval gate_open_pr of group a by lead (cccccccc): ${word} until 2026-12-02T08:00:00.000Z`];
    expect(seen(23)).toEqual({ lines: line("counts"), next: ["sdd goal resume g"] });
    expect(seen(24)).toEqual({ lines: line("counted"), next: ["sdd goal approve --id g --gate gate_open_pr --group a --actor <name>", "sdd goal resume g"] });
  });
});
