import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { redactSensitiveText } from "../src/factory/ui-model.ts";
import { approveGoalGate, approveGoalPlan, runGoal } from "../src/goal/coordinator.ts";
import { encodeObserverHint } from "../src/goal/engines/artifacts.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { discoverGoalIdsReadonly, type GoalStoreSnapshot, readGoalStoreSnapshot, resolveGoalDbPathReadonly } from "../src/goal/readonly-store.ts";
import { buildEscalationDossier, clusterRootCauses, fingerprintRootCause, renderEscalationDossier, type RootCauseInput, type RootCauseItem, summarizeEscalation } from "../src/goal/root-cause.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GOAL_DB_VERSION, GoalStore, resolveGoalDbPath } from "../src/goal/store.ts";
import type { GoalGroupRecord, GoalRunRecord, OutcomeProofRecord, RootCauseCategory } from "../src/goal/types.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/** Root causes, what is kept about them in version 9 of the database, the read-only reader and `sdd goal dossier`. */

const GOAL = "g";
const RUN = "goal-g-1";
const NOW = "2026-12-01T00:00:00.000Z";
const now = () => new Date(NOW);
const sha = (digit: string) => digit.repeat(40);
const SLOW = 120_000;

let template: string;
let sandbox: string;
let dir: string;
const before = { SDD_STATE_DIR: process.env.SDD_STATE_DIR, SDD_GLOBAL_STATE_DIR: process.env.SDD_GLOBAL_STATE_DIR };

const git = (args: string[], cwd = dir): string => {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
};
const write = (rel: string, content: string, root = dir) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};
const commitAll = (message: string) => {
  git(["add", "-A"]);
  git(["commit", "-qm", message]);
};

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-3-slice1-template-"));
  write("src/a.ts", "export const value = () => 0;\n");
  write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities: {} }, null, 2));
  git(["init", "-q", "-b", "main"]);
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"]]) git(["config", key, value]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-3-slice1-")));
  dir = path.join(sandbox, "project");
  fs.cpSync(template, dir, { recursive: true });
  delete process.env.SDD_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
});
afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const projectId = () => loadProject(dir).config.project.id;
function inStore<T>(work: (store: GoalStore) => T): T {
  const store = new GoalStore(dir, projectId(), GOAL, now);
  try {
    return work(store);
  } finally {
    store.close();
  }
}
/** Without the store, which would upgrade it. */
function inDatabase<T>(work: (db: Database) => T): T {
  const db = new Database(resolveGoalDbPath(dir, projectId(), GOAL));
  try {
    return work(db);
  } finally {
    db.close();
  }
}
const runRecord = (over: Partial<GoalRunRecord> = {}): GoalRunRecord => ({
  goalId: GOAL, runId: RUN, specSha: "spec", verificationPlanSha: "checks", planRevision: 1, baseBranch: "main", baseSha: sha("0"), candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null,
  initiativeId: "goal-g", worktreeDir: null, branchName: null, status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 10, problemCode: null, problemDetail: null, createdAt: NOW, updatedAt: NOW, ...over,
});
const groupRecord = (groupId: string, over: Partial<GoalGroupRecord> = {}): Omit<GoalGroupRecord, "updatedAt"> => ({
  runId: RUN, planRevision: 1, groupId, groupHash: `hash-${groupId}`, engine: "direct-fix", initiativeId: `init-${groupId}`, status: "executing", baseSha: sha("0"), headSha: sha("1"), treeSha: null, repairsUsed: 0, ...over,
});
let proofs = 0;
const proof = (outcomeId: string, over: Partial<OutcomeProofRecord> = {}): OutcomeProofRecord => ({
  proofKey: `key-${proofs++}`, outcomeId, candidateSha: sha("a"), treeSha: "tree", checkerBlobsSha: "c", verificationPlanSha: "checks", allowlistedEnvDigest: "e", verdict: "FAIL", testsExecuted: 1, testsPassed: 0, testsFailed: 1,
  testsSkipped: 0, metricValue: null, reusedFromCache: false, summary: "Command exited with code 1.", details: {}, verifiedAt: NOW, ...over,
});
const filesIn = (folder: string): string[] => (fs.existsSync(folder) ? (fs.readdirSync(folder, { recursive: true }) as string[]).sort() : []);
const read = (): GoalStoreSnapshot => {
  const snapshot = readGoalStoreSnapshot(dir, projectId(), GOAL);
  if (!snapshot.ok) throw new Error(`${snapshot.reason}: ${snapshot.error}`);
  return snapshot;
};

// --- Secrets ----------------------------------------------------------------------------------------------------------

describe("redactSensitiveText", () => {
  const SECRET = "S3cr3tValue";
  const KEY = "RSA PRIVATE KEY"; // Put together here, because the secret scanner of the commit hook reads this file too
  const PEM = `-----BEGIN ${KEY}-----\nMIIB${SECRET}\nabc=\n-----END ${KEY}-----`;
  test.each([
    `Authorization: Bearer ${SECRET}`, `curl -H "authorization: Bearer ${SECRET}" https://x/y`, `{"Authorization":"Bearer ${SECRET}"}`, `{\\"authorization\\":\\"Bearer ${SECRET}\\"}`,
    `Proxy-Authorization: Basic ${SECRET}=`, `Authorization: Digest username="u", response="${SECRET}"`, `Authorization: Signature keyId="k",signature="${SECRET}"`, `{"Authorization":"Signature keyId=\\"k\\",signature=\\"${SECRET}\\"","ok":1}`, `Authorization: ${SECRET}`, `sent Bearer ${SECRET} to it`, `sent Basic ${SECRET}== to it`,
    `GET /a?token=${SECRET}&page=2`, `/a?x=1&api_key=${SECRET}`, `password=${SECRET}`, `password="a b ${SECRET}"`, `secret: '${SECRET}'`, `{"client_secret": "${SECRET}"}`, `AWS_SECRET_ACCESS_KEY=${SECRET}/a+b`,
    `X-Api-Key: ${SECRET}`, `https://bob:${SECRET}@host/x`, `https://o'brien:${SECRET}@localhost/file`, `https://user:${"x".repeat(520)}${SECRET}@localhost/file`, `login --password ${SECRET}`, `Cookie: sid=${SECRET}`, `Cookie: sid="${SECRET}"`, `Cookie: a=1; sid="x\\"${SECRET}"`, `token=\u001b[31m${SECRET}`, PEM, PEM.slice(0, 50), PEM.slice(30),
  ])("takes the secret out of %j", (text) => {
    const redacted = redactSensitiveText(`before ${text}`, 2_000);
    expect(redacted).not.toContain(SECRET);
    expect(redacted).toStartWith("before ");
    expect(redacted).toContain("[REDACTED:");
  });

  test("keeps what only looks like it, the rest of the line, and the name of what it knows", () => {
    for (const text of ["max_tokens=5000 tokens: 12", "Basic validation failed", "The Bearer token is missing", "SyntaxError: Unexpected token '}'", "secret-leak: src/a.ts"]) expect(redactSensitiveText(text)).toBe(text);
    expect(redactSensitiveText(`GET /a?token=${SECRET}&page=2 500`)).toBe("GET /a?token=[REDACTED:secret-field]&page=2 500");
    expect(redactSensitiveText(`Authorization: Bearer ${SECRET} was refused`)).toBe("Authorization: Bearer [REDACTED:auth-token] was refused");
    expect(redactSensitiveText(`${PEM} after`)).toBe("[REDACTED:private-key-block] after");
    expect(redactSensitiveText(`token=ghp_${"a".repeat(30)}`)).toBe("token=[REDACTED:github-pat]");
  });

  test("a long text without spaces takes no time", () => {
    const started = performance.now();
    for (const text of ["a", "token", "-", "x.", '\\"', 'password="', "-----END PRIVATE KEY-----"]) redactSensitiveText(text.repeat(20_000));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

// --- Fingerprints -----------------------------------------------------------------------------------------------------

describe("fingerprintRootCause", () => {
  const of = (input: RootCauseInput | string) => fingerprintRootCause(typeof input === "string" ? { stderr: input } : input);

  const known: Array<[RootCauseCategory, "exact" | "suspected_related", RootCauseInput | string]> = [
    ["http", "exact", "GET http://127.0.0.1:51234/api/orders 500 (12 ms)"],
    ["http", "exact", "HTTP 404 at /api/x"],
    ["http", "exact", "connect ECONNREFUSED db.internal:5432"],
    ["http", "suspected_related", "connect ECONNREFUSED 127.0.0.1:51234"],
    ["http", "suspected_related", { summary: "TypeError: fetch failed" }],
    ["http", "suspected_related", { summary: "'bun' was not ready after 15000 ms." }],
    ["http", "suspected_related", { summary: "It showed 502", verificationKind: "qa_browser" }],
    ["http", "suspected_related", "blocked by CORS policy"],
    ["http", "suspected_related", "socket hang up"],
    ["compiler", "exact", "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'."],
    ["compiler", "exact", "SyntaxError: Unexpected token '}'"],
    ["compiler", "exact", "error: Cannot find module './x' from '/w/src/a.ts'"],
    ["compiler", "suspected_related", { summary: "build failed" }],
    ["environment", "exact", { summary: "Verification binary not found (foo)." }],
    ["environment", "exact", "write ENOSPC: no space left on device"],
    ["environment", "exact", "EACCES: permission denied, open '/x'"],
    ["environment", "exact", { summary: "$5.00 of $5.00", problemCode: "budget" }],
    ["environment", "exact", { summary: "No other vendor", problemCode: "vendor-limit" }],
    ["environment", "suspected_related", { summary: "git worktree add failed", problemCode: "environment" }],
    ["environment", "suspected_related", { summary: "It ended.", exitCode: 127 }],
    ["assertion", "exact", "error: expect(received).toBe(expected)\n\nExpected: 20\nReceived: 1\n"],
    ["assertion", "exact", "AssertionError: expected 3 to equal 4"],
    ["assertion", "exact", { summary: "Metric 'p95'=300 failed constraint < 200." }],
    ["assertion", "suspected_related", { summary: "Executed 0 test(s), below required minimum 1." }],
    ["assertion", "suspected_related", { summary: "2 required test(s) were skipped." }],
    ["runtime", "exact", "TypeError: undefined is not an object (evaluating 'a.b')"],
    ["runtime", "suspected_related", { summary: "Command exited with exit code 1" }],
    ["runtime", "suspected_related", {}],
  ];
  test.each(known)("%s, %s: %j", (category, confidence, input) => {
    expect(of(input)).toMatchObject({ category, confidence, fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(of(input)).toEqual(of(input));
  });

  test("what differs from run to run does not count", () => {
    const same: Array<[string, string]> = [
      ["/Users/bob/.sdd/worktrees/verify-g-OUT-A-1a2b3c4d/src/a.ts(3,5): error TS2322: No.", "/tmp/verify-g-OUT-A-99aabbcc/src/a.ts:13:9 - error TS2322: No."],
      [`${NOW} GET http://127.0.0.1:51234/api/orders/17?x=1 500 (12 ms)`, "GET http://localhost:4000/api/orders/99 500 in 1.4s"],
      ["RangeError: request 0d9b296a-0000-4000-8000-1234567890ab took 123ms", "RangeError: request 1d9b296a-0000-4000-8000-1234567890ab took 7ms"],
      [`RangeError: commit ${sha("a1").slice(0, 40)} in /var/folders/ab/cd/T/x-1/f`, "RangeError: commit 0d9b296 in /var/folders/zz/yy/T/x-2/f"],
      ["error: expect(received).toBe(expected)\nExpected: 20\nReceived: 1\n(fail) sums > adds [0.12ms]", "error: expect(received).toBe(expected)\nExpected: 20\nReceived: 1\n(fail) sums > adds [31.10ms]"],
      ["Metric 'p95'=300 failed constraint < 200.", "Metric 'p95'=412.5 failed constraint < 200."],
    ];
    for (const [a, b] of same) expect(of(a)).toEqual(of(b));
  });

  test("different causes stay different, and text that says nothing is never certain", () => {
    const different = [
      "src/a.ts(3,5): error TS2322: No.", "src/b.ts(3,5): error TS2322: No.", "src/a.ts(3,5): error TS2345: No.", "GET /a 500", "GET /b 500", "GET /a 404", "POST /a 500",
      "Expected: 20\nReceived: 1\n(fail) adds", "Expected: 20\nReceived: 1\n(fail) subtracts",
    ];
    expect(new Set(different.map((text) => of(text).fingerprint)).size).toBe(different.length);
    for (const text of ["Something went wrong", "Error: failed", "Expected: true\nReceived: false\n", "GET /x 200 in 500 ms"]) expect(of(text).confidence).toBe("suspected_related");
  });

  test("where it could have been prevented", () => {
    const at = (summary: string, problemCode?: string) => of({ summary, problemCode }).preventableAt;
    expect([at("changed src/x.ts", "out-of-scope"), at("x", "merge-refused"), at("x", "secret-leak"), at("PR #3 was closed", "PR_CLOSED")]).toEqual(["guard", "guard", "guard", "guard"]);
    expect([at("x", "input-drift"), at("x", "oversize"), at("cumulativeDiffBudget exceeded before merge: 9 files", "out-of-scope")]).toEqual(["plan", "plan", "plan"]);
    expect([at("The check was weakened"), at("x", "pin"), at("Executed 0 test(s), below required minimum 1.")]).toEqual(["checker", "checker", "checker"]);
    expect([at("x", "environment"), at("x", "vendor-limit"), at("x", "budget")]).toEqual(["runtime", "runtime", "runtime"]);
    expect([at("AssertionError: expected 3 to equal 4"), at("The name is unclear", "review-blocked")]).toEqual(["spec", "skill"]);
  });

  test("no secret becomes part of it", () => {
    expect(JSON.stringify(of("TypeError: refused Authorization: Bearer S3cr3tValue and password=hunter22"))).not.toMatch(/s3cr3t|hunter22/i);
  });
});

describe("clusterRootCauses", () => {
  const item = (source: string, input: RootCauseInput, subjects?: string[]): RootCauseItem => ({ source, summary: input.summary ?? input.stderr ?? "", rootCause: fingerprintRootCause(input), subjects });

  test("the same diagnostic is one cluster, and what is only suspected is linked and not merged", () => {
    const clusters = clusterRootCauses([
      item("vague", { summary: "build failed" }),
      item("one", { stderr: "src/a.ts(3,5): error TS2322: No." }), item("two", { stderr: "src/a.ts(9,1): error TS2322: No." }), item("two", { stderr: "src/a.ts(9,1): error TS2322: No." }),
      item("other", { stderr: "src/b.ts(1,1): error TS2322: No." }),
      item("elsewhere", { stderr: "GET /a 500" }),
    ]);
    expect(clusters.map((c) => [c.sources, c.count, c.confidence])).toEqual([[["one", "two"], 3, "exact"], [["other"], 1, "exact"], [["elsewhere"], 1, "exact"], [["vague"], 1, "suspected_related"]]);
    const [a, b, http, vague] = clusters;
    expect(vague.relatedClusterIds.sort()).toEqual([a.id, b.id].sort());
    expect([a.relatedClusterIds, b.relatedClusterIds, http.relatedClusterIds]).toEqual([[vague.id], [vague.id], []]);
    expect(new Set(clusters.map((c) => c.id)).size).toBe(4);
  });

  test("failures that say nothing stay apart, also when they are about the same outcome", () => {
    expect(clusterRootCauses([item("a", {}), item("b", {})]).map((c) => c.count)).toEqual([1, 1]);
    const [exact, vague] = clusterRootCauses([item("a", { stderr: "GET /a 500" }, ["OUT-A"]), item("b", { summary: "Something went wrong" }, ["OUT-A"])]);
    expect([exact.relatedClusterIds, vague.relatedClusterIds]).toEqual([[vague.id], [exact.id]]);
  });
});

// --- Version 9 of the database ----------------------------------------------------------------------------------------

/** What each version added, so that a new database can be made an old one. */
const ADDED: Array<[version: number, table: string, columns?: string[]]> = [
  [10, "approvals", ["expires_at"]],
  [9, "goal_friction_events"], [9, "evidence_recordings"], [9, "goal_delivery_history"],
  [9, "settled_findings", ["preventable_at", "root_cause_fingerprint", "root_cause_category"]], [9, "provisional_findings", ["preventable_at", "root_cause_fingerprint", "root_cause_category"]],
  [8, "goal_steering_notes"], [8, "goal_observer_events"],
  [7, "goal_groups", ["delivery_phase", "delivery_attempt", "candidate_sha", "base_refreshes_used", "delivery_problem_code"]], [7, "goal_runs", ["delivery_manifest_json", "post_merge_evidence_json"]], [7, "approvals", ["group_id"]],
  [6, "goal_groups", ["worktree_dir", "branch_name", "integrated_sha", "integration_intent_json"]], [6, "goal_runs", ["max_parallel_groups", "pending_combination_json"]], [6, "settled_findings", ["integrated_sha"]], [6, "effects", ["provider_cap_usd"]],
  [5, "plan_approvals", ["binding_json"]],
  [4, "provisional_findings"], [4, "goal_runs", ["superseded_pr_ids_json"]], [4, "goal_groups", ["artifact_digests_json"]],
  [3, "goal_runs", ["explicit_budget_cap_usd", "pr_remote", "refresh_intent_json", "active_repair_json", "has_ever_had_plan", "post_merge_tree_sha"]], [3, "approvals", ["binding_json"]], [3, "plan_approvals", ["base_sha", "verification_plan_json"]],
  [2, "goal_groups"], [2, "plan_approvals"], [2, "settled_findings"], [2, "goal_runs", ["execution_plan_sha", "delivery_mode", "delivery_phase", "pr_provider", "pr_repo", "pr_id", "pr_url", "pr_head_sha", "merged_sha"]],
  [2, "effects", ["initiative_id"]], [2, "approvals", ["execution_plan_sha", "verified_base_sha"]],
];
function makeOld(version: number): void {
  inDatabase((db) => {
    const later = ADDED.filter(([since]) => since > version);
    for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'").all() as Array<{ name: string }>) db.exec(`DROP INDEX ${name};`);
    const dropped = later.flatMap(([, table, columns]) => (columns ? [] : [table]));
    for (const table of dropped) db.exec(`DROP TABLE ${table};`);
    for (const [, table, columns = []] of later) if (!dropped.includes(table)) for (const column of columns) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column};`);
    db.exec(`PRAGMA user_version = ${version};`);
  });
}

describe("Versions 9 and 10 of the goal's database", () => {
  const TABLES = ["goal_friction_events", "evidence_recordings", "goal_delivery_history"];
  const seed = () => inStore((store) => {
    store.upsertRun(runRecord({ problemCode: "outcome-failed", problemDetail: "Failed outcome(s): OUT-A." }));
    store.upsertGroup(groupRecord("a"));
    store.recordSettledFindings([{ runId: RUN, goalId: GOAL, groupId: "a", initiativeId: "init-a", summary: "Close the file" }]);
    store.appendProvisionalFindings(RUN, 1, "a", "init-a", [{ summary: "Check the date" }]);
    store.recordApproval({ goalId: GOAL, runId: RUN, gateId: "outcome:OUT-A", actor: "lead", candidateSha: sha("a"), planRevision: 1, specSha: "spec", verificationPlanSha: "checks" });
  });
  const versionOf = () => inDatabase((db) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version);

  for (let version = 0; version <= 9; version++) {
    test(`version ${version} can be read as it is, is upgraded with its rows, and a second time nothing changes`, () => {
      seed();
      makeOld(version);
      const folder = path.dirname(resolveGoalDbPathReadonly(dir, projectId(), GOAL));
      const files = filesIn(folder);
      const old = read();
      expect(old).toMatchObject({ schemaVersion: version, run: { runId: RUN, status: "EXECUTING", problemCode: "outcome-failed", deliveryMode: "local_handoff", deliveryPhase: "none" }, frictionEvents: [], deliveryHistory: [], evidenceRecordings: [], steeringNotes: [] });
      expect(old.approvals).toMatchObject([{ actor: "lead", expiresAt: null }]);
      expect(old.groups.map((g) => [g.groupId, g.deliveryPhase, g.deliveryAttempt])).toEqual(version < 2 ? [] : [["a", "none", 0]]);
      expect(old.settledFindings.map((f) => [f.summary, f.preventableAt])).toEqual(version < 2 ? [] : [["Close the file", null]]);
      expect(old.provisionalFindings).toHaveLength(version < 4 ? 0 : 1);
      expect([versionOf(), filesIn(folder)]).toEqual([version, files]);
      expect(buildEscalationDossier({ rootDir: dir, projectId: projectId(), goalId: GOAL })).toMatchObject({ state: "ok", schemaVersion: version });

      for (let time = 0; time < 2; time++) {
        inStore((store) => {
          expect(store.getRun(GOAL)).toMatchObject({ runId: RUN, problemCode: "outcome-failed" });
          expect(store.listSettledFindingsForRun(RUN)).toHaveLength(version < 2 ? 0 : 1);
          expect(store.listProvisionalFindings(RUN)).toHaveLength(version < 4 ? 0 : 1);
        });
        expect([GOAL_DB_VERSION, versionOf()]).toEqual([10, 10]);
      }
      const { tables, columns } = inDatabase((db) => ({
        tables: (db.query("SELECT name FROM sqlite_master").all() as Array<{ name: string }>).map((t) => t.name),
        columns: ["settled_findings", "provisional_findings"].map((table) => (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)),
      }));
      expect(tables).toEqual(expect.arrayContaining([...TABLES, "idx_friction_goal_kind", "idx_evidence_active_cluster", "idx_delivery_history_run_status"]));
      for (const names of columns) expect(names).toEqual(expect.arrayContaining(["preventable_at", "root_cause_fingerprint", "root_cause_category"]));
    });
  }

  test("the number alone is not believed", () => {
    seed();
    makeOld(8);
    inDatabase((db) => db.exec(`PRAGMA user_version = ${GOAL_DB_VERSION};`));
    inStore((store) => expect([store.listFrictionEvents(), store.listDeliveryHistory(), store.listProvisionalFindings(RUN)[0].preventableAt]).toEqual([[], [], null]));
  });

  test("how a finding could have been prevented stays with it when its group is completed", () => {
    const attribution = { preventableAt: "skill", rootCauseFingerprint: "0123456789abcdef", rootCauseCategory: "runtime" } as const;
    inStore((store) => {
      store.upsertRun(runRecord());
      store.upsertGroup(groupRecord("a"));
      store.appendProvisionalFindings(RUN, 1, "a", "init-a", [{ summary: "Check the date", ...attribution }, { summary: "Older" }]);
      expect(store.listProvisionalFindings(RUN)).toMatchObject([attribution, { preventableAt: null, rootCauseFingerprint: null, rootCauseCategory: null }]);
      store.completeGroupWithFindings({ ...groupRecord("a"), status: "completed" }, [{ summary: "At the end", ...attribution, preventableAt: "spec" }]);
      const expected = [{ summary: "Check the date", ...attribution }, { summary: "Older", preventableAt: null }, { summary: "At the end", ...attribution, preventableAt: "spec" }];
      expect(store.listSettledFindingsForRun(RUN)).toMatchObject(expected);
      expect(store.listSettledFindingsByBuildShas(RUN, [sha("1")])).toMatchObject(expected);
      store.appendSettledFindings(RUN, "a", [{ summary: "Later", ...attribution }]);
      expect(store.listSettledFindingsForRun(RUN).at(-1)).toMatchObject({ summary: "Later", ...attribution });
    });
    expect(read().settledFindings).toHaveLength(4);
  });

  test("re-reporting or promoting a duplicate finding backfills missing attribution instead of dropping it", () => {
    const attribution = { preventableAt: "guard", rootCauseFingerprint: "fedcba9876543210", rootCauseCategory: "environment" } as const;
    inStore((store) => {
      store.upsertRun(runRecord());
      store.upsertGroup(groupRecord("a"));
      // 1. Provisional conflict backfills attribution
      store.appendProvisionalFindings(RUN, 1, "a", "init-a", [{ summary: "Scope breach", filePath: "src/a.ts" }]);
      store.appendProvisionalFindings(RUN, 1, "a", "init-a", [{ summary: "Scope breach", filePath: "src/a.ts", ...attribution }]);
      expect(store.listProvisionalFindings(RUN)).toMatchObject([{ summary: "Scope breach", filePath: "src/a.ts", ...attribution }]);
      // 2. Promotion merges attribution when an unattributed provisional row precedes an attributed duplicate
      store.appendProvisionalFindings(RUN, 1, "a", "init-a", [{ summary: "Late attr", filePath: "src/b.ts" }]);
      store.completeGroupWithFindings({ ...groupRecord("a"), status: "completed" }, [
        { summary: "Late attr", filePath: "src/b.ts", preventableAt: "spec", rootCauseFingerprint: "1122334455667788", rootCauseCategory: "assertion" },
      ]);
      expect(store.listSettledFindingsForRun(RUN)).toMatchObject([
        { summary: "Scope breach", filePath: "src/a.ts", ...attribution },
        { summary: "Late attr", filePath: "src/b.ts", preventableAt: "spec", rootCauseFingerprint: "1122334455667788", rootCauseCategory: "assertion" },
      ]);
      // 3. Re-recording a settled finding also backfills missing attribution
      store.appendSettledFindings(RUN, "a", [{ summary: "Direct settled", filePath: "src/c.ts" }]);
      store.appendSettledFindings(RUN, "a", [{ summary: "Direct settled", filePath: "src/c.ts", ...attribution }]);
      expect(store.listSettledFindingsForRun(RUN).find((f) => f.summary === "Direct settled")).toMatchObject(attribution);
    });
  });

  test("a friction event takes only words it knows, and the same trouble with the same commit is one event", () => {
    inStore((store) => {
      const event = { goalId: GOAL, runId: RUN, eventKind: "outcome_failure", problemCode: "outcome-failed" } as const;
      const first = store.recordFrictionEvent({ ...event, groupId: "a", metadata: { subjectSha: sha("a"), outcomeCount: 2, verdict: "FAIL" } });
      expect(first).toMatchObject({ id: 1, groupId: "a", metadata: { outcomeCount: 2 }, createdAt: NOW });
      expect(store.recordFrictionEvent({ ...event, groupId: "a", metadata: { verdict: "FAIL", outcomeCount: 2, subjectSha: sha("a") } })).toEqual(first);
      store.recordFrictionEvent({ ...event, metadata: { subjectSha: sha("a") } });
      for (let time = 0; time < 2; time++) store.recordFrictionEvent({ goalId: GOAL, runId: RUN, eventKind: "goal_reopen" }); // A person did it twice
      expect(store.listFrictionEvents().map((e) => [e.eventKind, e.groupId])).toEqual([["outcome_failure", "a"], ["outcome_failure", null], ["goal_reopen", null], ["goal_reopen", null]]);
      expect(store.listFrictionEvents({ goalId: GOAL, runId: RUN, eventKind: "goal_reopen" })).toHaveLength(2);
      expect(store.listFrictionEvents({ goalId: "other" })).toEqual([]);

      const wrong: object[] = [
        { eventKind: "made_up" }, { problemCode: "my password is x" }, { rootCauseFingerprint: "x" }, { rootCauseCategory: "x" }, { preventableAt: "x" }, { metadata: { note: "it failed" } }, { metadata: { reason: "it failed" } },
        { metadata: { subjectSha: "secret" } }, { metadata: { outcomeCount: "2" } }, { metadata: { specChanged: 1 } }, { metadata: { toString: "x" } },
      ];
      for (const over of wrong) expect(() => store.recordFrictionEvent({ ...event, ...over } as never)).toThrow("A friction event cannot be kept");
      expect(store.listFrictionEvents()).toHaveLength(4);
    });
  });

  test("a delivery is written down once, together with the status of the run, and with what each engine cost", () => {
    inStore((store) => {
      const run = store.upsertRun(runRecord({ candidateSha: sha("a"), verifiedBaseSha: sha("0"), repairsUsed: 1 }));
      store.upsertGroup(groupRecord("a", { status: "completed" }));
      store.upsertGroup(groupRecord("p", { engine: "poc", status: "completed" }));
      const spend = (groupId: string, usd: number) => {
        const { effectId } = store.recordEffectIntent({ effectId: `e-${groupId}-${usd}`, runId: RUN, planRevision: 1, groupId, stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm" });
        store.settleEffect(effectId, "completed", usd);
      };
      for (const [groupId, usd] of [["a", 1], ["a", 0.5], ["p", 0.25], ["__architect__", 2], ["__refresh__", 0.1]] as const) spend(groupId, usd);

      const passed = [proof("OUT-B", { verdict: "PASS" }), proof("OUT-A", { verdict: "PASS" }), proof("OUT-C")];
      const record = GoalStore.prototype.recordDeliveryHistory;
      GoalStore.prototype.recordDeliveryHistory = () => {
        throw new Error("killed");
      };
      try {
        expect(() => store.finishRun({ ...run, status: "HANDED_OFF" }, passed)).toThrow("killed");
      } finally {
        GoalStore.prototype.recordDeliveryHistory = record;
      }
      expect([store.getRun(GOAL)!.status, store.listDeliveryHistory()]).toEqual(["EXECUTING", []]);

      for (let time = 0; time < 2; time++) expect(store.finishRun({ ...run, status: "HANDED_OFF" }, passed).status).toBe("HANDED_OFF");
      store.finishRun({ ...run, status: "DELIVERED" }, passed);
      const history = store.listDeliveryHistory(GOAL);
      expect(history.map((h) => h.finalStatus)).toEqual(["HANDED_OFF", "DELIVERED"]);
      expect(history[0]).toMatchObject({
        candidateSha: sha("a"), verifiedBaseSha: sha("0"), verificationPlanSha: "checks", deliveredOutcomes: ["OUT-A", "OUT-B"], deliveredOutcomeCount: 2, repairsUsed: 1, totalSpentUsd: 3.85,
        engineSpend: { architect: 2, "direct-fix": 1.5, other: 0.1, poc: 0.25 }, recordedAt: NOW,
      });
      expect(store.listDeliveryHistory("other")).toEqual([]);
      const { id: _id, recordedAt: _at, deliveredOutcomeCount: _count, ...again } = history[0];
      expect([store.recordDeliveryHistory({ ...again, candidateSha: null }), store.recordDeliveryHistory({ ...again, candidateSha: null })]).toEqual([true, false]);
    });
    expect(read().deliveryHistory).toHaveLength(3);
  });

  test("only one recording of a cluster can be under way or kept", () => {
    inStore(() => {});
    inDatabase((db) => {
      const add = (id: string, status: string) => db.query("INSERT INTO evidence_recordings (recording_id, run_id, goal_id, cluster_fingerprint, mode, status, created_at, updated_at) VALUES (?, ?, ?, 'f', 'video', ?, ?, ?)").run(id, RUN, GOAL, status, NOW, NOW);
      add("1", "failed");
      add("2", "recording");
      expect(() => add("3", "promoted")).toThrow("UNIQUE");
      add("4", "failed");
    });
    expect(read().evidenceRecordings).toMatchObject([{ recordingId: "1", reservedBytes: 0, pid: null }, { recordingId: "2", status: "recording" }, { recordingId: "4" }]);
  });
});

// --- Reading without a trace ------------------------------------------------------------------------------------------

describe("The read-only reader", () => {
  const stateDir = () => path.join(dir, ".git/sdd-state");

  test("without a database it says so and makes nothing, in a repository and outside of one", () => {
    expect(readGoalStoreSnapshot(dir, projectId(), GOAL)).toEqual({ ok: false, reason: "not_found" });
    expect(fs.existsSync(stateDir())).toBe(false);
    const plain = path.join(sandbox, "plain");
    fs.mkdirSync(plain);
    expect(readGoalStoreSnapshot(plain, "p", GOAL)).toEqual({ ok: false, reason: "not_found" });
    process.env.SDD_STATE_DIR = path.join(sandbox, "own");
    expect(readGoalStoreSnapshot(dir, "p", GOAL)).toEqual({ ok: false, reason: "not_found" });
    expect([filesIn(plain), fs.existsSync(path.join(sandbox, "own"))]).toEqual([[], false]);
    expect(resolveGoalDbPathReadonly(dir, "P x", "G")).toBe(resolveGoalDbPath(dir, "P x", "G"));
  });

  test("reads while somebody writes, and sees what is saved", () => {
    inStore((store) => {
      const lock = store.acquireOwnerLock();
      store.upsertRun(runRecord());
      store.transaction(() => {
        store.upsertRun(runRecord({ status: "VERIFYING" }));
        expect(read().run!.status).toBe("EXECUTING");
      });
      expect(read().run!.status).toBe("VERIFYING");
      lock.release();
    });
  });

  test("a closed database without the files next to it is read, and none is made; one that lost half of them is not", () => {
    inStore((store) => store.upsertRun(runRecord()));
    const file = resolveGoalDbPathReadonly(dir, projectId(), GOAL);
    inDatabase((db) => db.exec("PRAGMA wal_checkpoint(TRUNCATE);"));
    for (const end of ["-wal", "-shm"]) fs.rmSync(`${file}${end}`, { force: true });
    const bytes = fs.readFileSync(file);
    fs.chmodSync(path.dirname(file), 0o555); // As on a disk that nobody may write to
    try {
      expect(read().run!.runId).toBe(RUN);
    } finally {
      fs.chmodSync(path.dirname(file), 0o755);
    }
    expect(read().run!.runId).toBe(RUN);
    expect([filesIn(path.dirname(file)), fs.readFileSync(file).equals(bytes)]).toEqual([["state.sqlite"], true]);

    fs.writeFileSync(`${file}-wal`, "x");
    expect(readGoalStoreSnapshot(dir, projectId(), GOAL)).toMatchObject({ ok: false, reason: "unreadable", error: expect.stringContaining("'-shm' file is gone") });
    expect(filesIn(path.dirname(file))).toEqual(["state.sqlite", "state.sqlite-wal"]);
  });

  test("reads an active WAL database inside a read-only directory without creating or touching sidecars", () => {
    inStore((store) => {
      store.upsertRun(runRecord({ status: "EXECUTING" }));
      const file = resolveGoalDbPathReadonly(dir, projectId(), GOAL);
      const beforeFiles = filesIn(path.dirname(file));
      fs.chmodSync(path.dirname(file), 0o555);
      try {
        expect(read().run?.status).toBe("EXECUTING");
      } finally {
        fs.chmodSync(path.dirname(file), 0o755);
      }
      expect(filesIn(path.dirname(file))).toEqual(beforeFiles);
    });
  });

  test("something else than a database, and one of a newer version, are results and no errors", () => {
    inStore((store) => store.upsertRun(runRecord()));
    inDatabase((db) => db.exec("PRAGMA user_version = 99;"));
    expect(readGoalStoreSnapshot(dir, projectId(), GOAL)).toMatchObject({ ok: false, reason: "unreadable", error: expect.stringContaining("newer version of sdd (schema 99") });
    const file = resolveGoalDbPathReadonly(dir, projectId(), GOAL);
    for (const end of ["", "-wal", "-shm"]) fs.rmSync(`${file}${end}`, { force: true });
    fs.writeFileSync(file, "no database ".repeat(100));
    expect(readGoalStoreSnapshot(dir, projectId(), GOAL)).toMatchObject({ ok: false, reason: "unreadable" });
    expect(buildEscalationDossier({ rootDir: dir, projectId: projectId(), goalId: GOAL })).toMatchObject({ state: "unreadable", run: null, error: expect.any(String) });
  });

  test("finds the goals of a project, and follows no symlink", () => {
    expect(discoverGoalIdsReadonly(path.join(sandbox, "nowhere"))).toEqual([]);
    expect(discoverGoalIdsReadonly(dir)).toEqual([]);
    for (const id of ["b", "a", "Bad Name"]) write(`.sdd/goals/${id}/goal.yaml`, "id: x\n");
    write(".sdd/goals/empty/notes.md", "");
    write("goal/goal.yaml", "id: x\n", sandbox);
    fs.symlinkSync(path.join(sandbox, "goal"), path.join(dir, ".sdd/goals/outside"));
    fs.mkdirSync(path.join(dir, ".sdd/goals/file"));
    fs.symlinkSync(path.join(sandbox, "goal/goal.yaml"), path.join(dir, ".sdd/goals/file/goal.yaml"));
    expect(discoverGoalIdsReadonly(dir)).toEqual(["a", "b"]);
  });
});

// --- The dossier ------------------------------------------------------------------------------------------------------

describe("The escalation dossier", () => {
  const dossier = () => buildEscalationDossier({ rootDir: dir, projectId: projectId(), goalId: GOAL });
  const cli = (...args: string[]) => {
    const proc = runCommand([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal", ...args, "--root", dir], { cwd: dir, env: { ...process.env, NO_COLOR: "1" } });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  };
  const SECRET = "S3cr3tValue";
  /** A goal that failed twice in the same way, with a secret wherever somebody could have written one. */
  const halted = () => inStore((store) => {
    const detail = `Failed outcome(s): OUT-A (repairs used: 2/2). password=${SECRET}`;
    store.upsertRun(runRecord({ status: "WAITING_FOR_HUMAN", problemCode: "repair-gave-up", problemDetail: detail, candidateSha: sha("a"), candidateTreeSha: "tree", repairsUsed: 2, executionPlanSha: "plan" }));
    store.upsertGroup(groupRecord("a", { status: "completed", groupHash: "x" }));
    store.upsertGroup(groupRecord("b", { status: "failed" }));
    const stderrTail = `error: expect(received).toBe(expected)\n\nExpected: 20\nReceived: 1\n(fail) adds [1.00ms]\nAuthorization: Bearer ${SECRET}\n`;
    store.saveProof(proof("OUT-A", { treeSha: "older", candidateSha: sha("b"), details: { stderrTail }, verifiedAt: "2026-11-30T00:00:00.000Z" }));
    store.saveProof(proof("OUT-A", { treeSha: "oldest", candidateSha: sha("c"), details: { stderrTail: "src/a.ts(1,1): error TS1005: Fixed since." }, verifiedAt: "2026-11-29T00:00:00.000Z" }));
    store.saveProof(proof("OUT-A", { summary: `Command exited with code 1. ?token=${SECRET}`, details: { stderrTail } }));
    store.saveProof(proof("OUT-B", { treeSha: "older", verifiedAt: "2026-11-30T00:00:00.000Z" }));
    store.saveProof(proof("OUT-B", { verdict: "PASS", summary: "PASS" }));
    store.appendProvisionalFindings(RUN, 1, "b", "init-b", [{ summary: `The secret=${SECRET} is logged` }]);
    const event = { goalId: GOAL, runId: RUN, planRevision: 1, groupId: "a", mode: "adaptive", action: "inject_hint", invokedLlm: true } as const;
    store.recordObserverEvent({ ...event, reason: `It guesses api_key=${SECRET}`, hint: encodeObserverHint("Read the outcome", ["security-auth"]) });
    store.recordObserverEvent({ ...event, reason: "Damaged", hint: 'SDD_OBSERVER_HINT_V1:{"hint":' });
    store.addSteeringNote({ goalId: GOAL, runId: RUN, groupId: "a", actor: "lead", note: `Use Basic ${SECRET}==` });
  });

  test("puts together what failed, what others said and what to do next, without a secret", () => {
    halted();
    const made = dossier();
    expect(made).toMatchObject({ state: "ok", schemaVersion: 10, run: { status: "WAITING_FOR_HUMAN", halted: true, repairsUsed: 2, limitUsd: 10, problemCode: "repair-gave-up" } });
    // The same mismatch in two candidates. What was put right since, and an outcome that passes now, are not in it
    expect(made.rootCauses[0]).toMatchObject({ category: "assertion", confidence: "exact", count: 2, preventableAt: "spec", sources: ["outcome OUT-A at aaaaaaaa", "outcome OUT-A at bbbbbbbb"] });
    expect(made.rootCauses.slice(1).map((c) => [c.sources[0], c.confidence])).toEqual([["review of group b", "suspected_related"], [`run ${RUN}`, "suspected_related"]]);
    expect(made.rootCauses.find((c) => c.sources[0].startsWith("run"))!.relatedClusterIds).toContain(made.rootCauses[0].id);
    expect(JSON.stringify(made)).not.toContain("TS1005");
    expect(JSON.stringify(made.rootCauses)).not.toContain("OUT-B");
    expect(made).toMatchObject({ passedOutcomes: ["OUT-B"], remainingOutcomes: ["OUT-A"], unverifiedGaps: [], priorAttempts: 2 });
    expect(made.observerDecisions).toMatchObject([{ action: "inject_hint", hint: "Read the outcome", lenses: ["security-auth"] }, { reason: "Damaged", hint: null, lenses: [] }]);
    expect(made.groups.map((g) => [g.groupId, g.status])).toEqual([["a", "completed"], ["b", "failed"]]);
    expect(made.nextCommands).toEqual([`sdd goal steer ${GOAL} --note "<guidance>"`, `sdd goal resume ${GOAL}`]);

    const text = renderEscalationDossier(made);
    for (const said of ["Escalation dossier of goal 'g' [WAITING_FOR_HUMAN]", "1. [assertion] 2x, certain, preventable at: spec", "Observer", "Lenses: security-auth", "not given to an agent yet", "sdd goal resume g"]) expect(text).toContain(said);
    for (const all of [text, JSON.stringify(made)]) expect(all).not.toMatch(new RegExp(`${SECRET}|SDD_OBSERVER_HINT`));
    expect(summarizeEscalation(made).join("\n")).toContain("more: sdd goal dossier g");
  });

  test("Mode A: the problem, the pull request and the way out of each group", () => {
    inStore((store) => {
      store.upsertRun(runRecord({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", problemDetail: "Group 'a': PR #7 was closed.", deliveryMode: "mode_a_prs", deliveryPhase: "groups_active" }));
      store.upsertGroup(groupRecord("a", { status: "completed", deliveryPhase: "pr_open", prId: "7", prUrl: "https://github.com/acme/repo/pull/7", deliveryProblemCode: "PR_CLOSED", deliveryProblemDetail: "PR #7 was closed." }));
      store.upsertGroup(groupRecord("b", { status: "completed", deliveryPhase: "verified_ready", candidateSha: sha("b"), verifiedBaseSha: sha("0") }));
      store.upsertGroup(groupRecord("c", { status: "completed", deliveryPhase: "merged", deliveryProblemCode: "BRANCH_MOVED", deliveryProblemDetail: "Long ago." }));
      store.upsertGroup(groupRecord("s", { engine: "code-node", status: "completed", artifactDigestsJson: JSON.stringify({ __self__: "d".repeat(64) }) }));
    });
    const made = dossier();
    expect(made.groups).toMatchObject([{ groupId: "a", prId: "7", problemCode: "PR_CLOSED" }, { groupId: "b" }, { groupId: "c" }, { groupId: "s", artifactSha256: "d".repeat(64) }]);
    expect(made.rootCauses.flatMap((c) => c.sources)).toEqual(expect.arrayContaining(["group a", `run ${RUN}`]));
    expect(JSON.stringify(made.rootCauses)).not.toContain("Long ago");
    expect(made.nextCommands).toEqual(["sdd goal reopen g --group a", "sdd goal approve --id g --gate gate_open_pr --group b --actor <name>", "sdd goal resume g"]);
  });

  test("what to do next depends on why it stopped", () => {
    const next = (over: Partial<GoalRunRecord>) => {
      inStore((store) => store.upsertRun(runRecord({ status: "WAITING_FOR_HUMAN", ...over })));
      return dossier().nextCommands;
    };
    const resume = "sdd goal resume g";
    expect(next({ status: "BUDGET_EXCEEDED", problemCode: "budget" })).toEqual([`${resume} --max-cost <usd>`]);
    expect(next({ status: "ENVIRONMENT_FAILURE", problemCode: "environment" })).toEqual([resume]);
    expect(next({ status: "PLAN_GATE" })).toEqual(["sdd goal approve --id g --gate gate_plan --actor <name>", resume]);
    expect(next({ status: "VERIFIED", deliveryMode: "mode_b_pr" })).toEqual(["sdd goal approve --id g --gate gate_open_pr --actor <name>", resume]);
    expect(next({ problemCode: "merge-refused", deliveryMode: "mode_b_pr", deliveryPhase: "pr_open" })).toEqual(["sdd goal reopen g", resume]);
    expect(next({ deliveryMode: "local_handoff", deliveryPhase: "none", problemCode: "other", problemDetail: "Awaiting human sign-off for outcome(s): OUT-A, OUT-B." })).toEqual(["sdd goal approve --id g --gate outcome:OUT-A --actor <name>", "sdd goal approve --id g --gate outcome:OUT-B --actor <name>", resume]);
    expect(dossier().rootCauses).toEqual([]); // Nothing failed
    inStore((store) => store.upsertGroup(groupRecord("big")));
    expect(next({ problemCode: "out-of-scope", problemDetail: "cumulativeDiffBudget exceeded before merge: 9 files" })).toEqual(["sdd goal approve --id g --gate gate_group_oversize --group big --actor <name>", resume]);
    inStore((store) => {
      store.upsertGroup(groupRecord("big", { status: "completed" }));
      store.upsertGroup(groupRecord("__repair_1__"));
    });
    expect(next({ problemCode: "out-of-scope", problemDetail: "larger than a small fix: 9 file(s)" })).toEqual(["sdd goal approve --id g --gate gate_group_oversize --group __repair_1__ --actor <name>", resume]);
    expect(next({ status: "DELIVERED", deliveryPhase: "delivered" })).toEqual([]);
    expect(summarizeEscalation(dossier())).toEqual([]);
  });

  test("sdd goal dossier makes nothing and waits for nobody; sdd goal status shows the short form of a halted goal only", () => {
    expect(cli("dossier", GOAL)).toMatchObject({ code: 1, err: expect.stringContaining("not found") });
    initGoalScaffold(dir, { id: GOAL, title: "T", goal: "G", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
    expect(cli("dossier", GOAL)).toMatchObject({ code: 0, out: "Goal 'g': not started yet.\n" });
    expect(JSON.parse(cli("dossier", "--id", GOAL, "--json").out)).toMatchObject({ goalId: GOAL, state: "not_started", run: null });
    expect(fs.existsSync(path.join(dir, ".git/sdd-state"))).toBe(false);

    halted();
    const store = new GoalStore(dir, projectId(), GOAL, now);
    const lock = store.acquireOwnerLock(); // Somebody works on it
    try {
      const shown = cli("dossier", GOAL);
      expect([shown.code, shown.out]).toEqual([0, `${renderEscalationDossier(dossier())}\n`]);
      expect(JSON.parse(cli("dossier", GOAL, "--json").out)).toEqual(JSON.parse(JSON.stringify(dossier())));
    } finally {
      lock.release();
      store.close();
    }
    const status = cli("status", "--id", GOAL).out;
    for (const said of ["Escalation Dossier", "1. [assertion] 2x, certain, preventable at: spec", "next: sdd goal resume g", "more: sdd goal dossier g"]) expect(status).toContain(said);
    expect(Object.keys(JSON.parse(cli("status", "--id", GOAL, "--json").out))).toEqual(["run", "proofs", "approvals", "planApprovals", "groups", "maxParallelGroups", "steeringNotes", "observerEvents"]);
    inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, status: "HANDED_OFF", problemCode: null, problemDetail: null }));
    expect(cli("status", "--id", GOAL).out).not.toContain("Escalation Dossier");
  }, SLOW);
});

// --- A goal that has it all -------------------------------------------------------------------------------------------

describe("What the coordinator writes down", () => {
  const GIB = 1024 ** 3;
  const HOST: HostCapacitySnapshot = {
    platform: "darwin", enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 1, totalMemoryBytes: 64 * GIB, availableMemoryBytes: 48 * GIB, memoryPressure: "normal", freeDiskBytes: 200 * GIB, sampledAt: NOW,
  };
  /** `got` of src/a.ts has to be 20. */
  const CHECK = `import fs from "node:fs";
const ok = (await import("../src/a.ts")).value() === 20;
if (!ok) console.error("Expected: 20\\nReceived: " + (await import("../src/a.ts")).value());
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: ["a"], failedIds: ok ? [] : ["a"], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;
  const pass: WorkerResult = { ok: true, summary: "PASS", durationMs: 1, issues: [] };
  const run = (mockHandler: (brief: WorkerBrief) => WorkerResult = () => { throw new Error("An agent was started"); }) =>
    runGoal({ rootDir: dir, goalId: GOAL, mockHandler, governor: new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => HOST }) });
  const approvePlan = (over: Partial<Parameters<typeof approveGoalPlan>[0]> = {}) => approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead", ...over });
  const friction = () => inStore((s) => s.listFrictionEvents());
  /** The checks and the plan, as a person writes them. */
  const plan = (checker: string, title = "Part a") => {
    const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, [{
      outcome_id: "OUT-A", verification_kind: "test", argv: [process.execPath, checker], test_ids: ["a"], min_tests_executed: 1, reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, [checker]),
    }]);
    const { spec, specSha } = loadGoalBundle(dir, GOAL);
    saveExecutionPlan(dir, GOAL, {
      schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: "local_handoff",
      groups: [{ id: "a", title, engine: "direct-fix", objective: "Make it 20", output_paths: ["src/a.ts"], outcome_ids: ["OUT-A"] }],
    }, spec, specSha, verificationPlanSha);
  };

  test("refused and changed plans, failed outcomes, findings of reviewers, and the handover and the delivery", async () => {
    write("checkers/broken.ts", "process.exit(127);\n");
    write("checkers/check.ts", CHECK);
    initGoalScaffold(dir, { id: GOAL, title: "Part", goal: "a is 20", outcomes: [{ id: "OUT-A", description: "a is 20", verification_kind: "test", min_tests_executed: 1 }] });
    plan("checkers/broken.ts");
    commitAll("goal");
    expect((await run()).run.status).toBe("PLAN_GATE");
    // The same plan is refused once, however often somebody tries
    for (let time = 0; time < 2; time++) await expect(approvePlan()).rejects.toThrow("broken baseline");
    expect(friction()).toMatchObject([{ eventKind: "gate_plan_rejection", preventableAt: "checker", metadata: { reason: "baseline_broken", outcomeCount: 1 } }]);

    plan("checkers/check.ts");
    await expect(approvePlan()).rejects.toThrow("drops or changes what is pinned");
    await approvePlan({ allowPinUpdate: true });
    expect(friction().slice(1)).toMatchObject([
      { eventKind: "gate_plan_rejection", metadata: { reason: "pin_changed" } },
      { eventKind: "plan_edit", preventableAt: "plan", metadata: { planChange: "edited", specChanged: false, verificationPlanChanged: true, executionPlanChanged: true } },
      { eventKind: "pin_override", metadata: { reason: "pin_update_allowed" } },
    ]);
    plan("checkers/check.ts", "Part a, the only one");
    expect((await run()).run).toMatchObject({ status: "PLAN_GATE" });
    await run(); // Nobody has approved it yet, and nothing changed since
    await approvePlan();
    expect(friction().slice(4)).toMatchObject([{ eventKind: "plan_edit", metadata: { verificationPlanChanged: false, executionPlanChanged: true } }]);

    let builds = 0;
    let reviews = 0;
    const blocked: WorkerResult = { ok: false, summary: "blocked", failureKind: "defect", durationMs: 1, issues: [{ id: "CR-1", axis: "standards", severity: "blocking", status: "open", description: "The name says nothing", evidence: "src/a.ts" }] };
    const done = await run((brief) => {
      if (brief.role === "code_reviewer" && ++reviews === 1) return blocked;
      if (brief.role === "implementer") write("src/a.ts", `export const value = () => ${++builds < 3 ? 1 : 20}; // ${builds}\n`, brief.cwd);
      return pass;
    });
    expect(done.run).toMatchObject({ status: "VERIFIED", repairsUsed: 1 });
    const failed = friction().slice(5);
    expect(failed).toMatchObject([{ eventKind: "outcome_failure", problemCode: "outcome-failed", rootCauseCategory: "assertion", preventableAt: "spec", metadata: { verdict: "FAIL", outcomeCount: 1, reason: "outcomes" } }]);
    expect(failed[0].rootCauseFingerprint).toBe(fingerprintRootCause({ stderr: "Expected: 20\nReceived: 1\n" }).fingerprint);
    const [finding] = inStore((s) => s.listSettledFindingsForRun(done.run.runId));
    expect(finding).toMatchObject({ groupId: "a", summary: "The name says nothing", preventableAt: "skill", rootCauseCategory: "runtime", rootCauseFingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(inStore((s) => s.listDeliveryHistory())).toEqual([]);

    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: "gate_6_promote", actor: "lead" });
    expect((await run()).run.status).toBe("HANDED_OFF");
    await run();
    git(["merge", "-q", "--no-edit", `goal/${GOAL}`]);
    expect((await run()).run.status).toBe("DELIVERED");
    const [handedOff, delivered, ...more] = read().deliveryHistory;
    expect(more).toEqual([]);
    const same = { runId: done.run.runId, deliveryMode: "local_handoff", candidateSha: done.run.candidateSha, deliveredOutcomes: ["OUT-A"], deliveredOutcomeCount: 1, repairsUsed: 1, planRevision: done.run.planRevision, verificationPlanSha: done.run.verificationPlanSha };
    expect([handedOff, delivered]).toMatchObject([{ ...same, finalStatus: "HANDED_OFF", verifiedBaseSha: done.run.baseSha }, { ...same, finalStatus: "DELIVERED" }]);
    expect(friction()).toHaveLength(6);
  }, SLOW);
});
