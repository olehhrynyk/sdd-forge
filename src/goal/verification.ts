import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveWorktreesDir } from "../factory/concurrency.ts";
import { WITHOUT_HOOKS } from "../factory/leftovers.ts";
import { RunError } from "../factory/problems.ts";
import type { ResourceGovernor } from "../factory/resource-governor.ts";
import { runCommand } from "../run-command.ts";
import { type AllowlistedArgvRunResult, buildAllowlistedVerificationEnv, runArgvAllowlisted } from "../tools-runner.ts";
import { type CapturedEvidence, captureFailureEvidence, findPlanRecordingFlag } from "./evidence-capture.ts";
import { rootCauseOfProof } from "./root-cause.ts";
import { canonicalJson, normalizeSafeRepoRelPath, resolveConfinedNoSymlink, sha256Text } from "./spec.ts";
export { resolveConfinedNoSymlink };
import { ServiceHarnessError, substitutePort, withServiceHarness } from "./service-harness.ts";
import type { GoalStore } from "./store.ts";
import { truthMapFile } from "./truth-map.ts";
import type {
  GoalOutcomeIntent,
  GoalSpec,
  OutcomeMetricConstraint,
  OutcomeProofRecord,
  PinnedCheckerBlob,
  RecordEvidenceMode,
  VerificationBinding,
  VerificationPlan,
} from "./types.ts";

export interface ParsedStructuredReport {
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
  executedIds: string[];
  failedIds: string[];
  skippedIds: string[];
  flakyIds: string[];
  metrics: Record<string, number>;
}

export interface VerifyCandidateOptions {
  rootDir: string;
  store: GoalStore;
  spec: GoalSpec;
  specSha: string;
  plan: VerificationPlan;
  verificationPlanSha: string;
  planRevision: number;
  candidateSha: string;
  /** Only sign-offs given in this run count. */
  runId: string;
  /** Verifies only these outcomes. The proofs still belong to the whole verification plan. Left out: all of them. */
  outcomeIds?: string[];
  /** Only sign-offs of this group count, and without it only those of the whole goal. */
  groupId?: string | null;
  /** Optional Phase 2A strict approval binding & post-merge human_signoff carryover. */
  executionPlanSha?: string | null;
  verifiedBaseSha?: string | null;
  priorVerifiedCandidateSha?: string | null;
  priorVerifiedTreeSha?: string | null;
  noProofCache?: boolean;
  timeoutMs?: number;
  now?: () => Date;
  /** Refuses a checkout when the disk is too full, and tells the checks how many tests may run at once (`SDD_TEST_CONCURRENCY`). */
  governor?: ResourceGovernor;
  /**
   * `--record-evidence`: whether a browser check that failed is run once more to record it. Off when left out. Only what the
   * operator said on the command line may get here, never something of the goal's files.
   */
  recordEvidence?: RecordEvidenceMode;
  /** Whether a failure goes to a person now, because no repair may start. By outcome where that differs. For `on_escalation`. */
  isEscalation?: boolean | ((outcomeId: string) => boolean);
  onEvent?: (msg: string) => void;
}

export interface VerifyCandidateResult {
  ok: boolean;
  status: "VERIFIED" | "FAILED" | "INCONCLUSIVE" | "WAITING_FOR_HUMAN";
  candidateSha: string;
  treeSha: string;
  proofs: OutcomeProofRecord[];
  failedOutcomes: string[];
  inconclusiveOutcomes: string[];
  awaitingApprovalOutcomes: string[];
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const proc = runCommand(["git", ...args], { cwd });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
  };
}

export function resolveTreeSha(rootDir: string, commitSha: string): string {
  const res = runGit(["rev-parse", `${commitSha}^{tree}`], rootDir);
  if (!res.ok || !res.stdout) {
    throw new RunError("environment", `Cannot resolve tree SHA for '${commitSha}': ${res.stderr}`);
  }
  return res.stdout;
}

export function computeCheckerBlobsSha(pinned?: PinnedCheckerBlob[]): string {
  const sorted = [...(pinned ?? [])].sort((a, b) => a.path.localeCompare(b.path));
  return sha256Text(canonicalJson(sorted));
}

/**
 * Directly hashes the resolved executable's bytes (no size/mtime memoization) so replacing a runtime
 * at the same path always invalidates cached proofs. Returns null if the executable cannot be hashed,
 * which disables proof reuse for that binding (Gap C).
 */
function computeExecutableIdentityDigest(resolvedBin: string): string | null {
  if (!resolvedBin) return null;
  try {
    const real = fs.realpathSync(resolvedBin);
    const stat = fs.statSync(real);
    if (!stat.isFile()) return null;
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(fs.readFileSync(real));
    return `${real}@${hasher.digest("hex")}`;
  } catch {
    return null;
  }
}

export function computeAllowlistedEnvDigestWithCacheability(binding: VerificationBinding): {
  digest: string;
  executableHashed: boolean;
} {
  const { env } = buildAllowlistedVerificationEnv({
    allowEnv: binding.allow_env,
    envValues: binding.env_values,
  });
  const sortedEnvValues: Record<string, string> = {};
  for (const key of Object.keys(env).sort()) {
    sortedEnvValues[key] = env[key];
  }
  const resolve = (binary: string, pathEnv?: string) => (binary ? (Bun.which(binary, { PATH: pathEnv }) ?? binary) : "");
  const resolvedBin = resolve(binding.argv?.[0] ?? "", env.PATH);
  const resolvedBinDigest = computeExecutableIdentityDigest(resolvedBin);
  // What the service is, its effective allowlisted environment, and which program runs it decide the verdict as much as the check itself
  const harness = binding.service_harness;
  let serviceEnvSorted: Record<string, string> | undefined;
  let serviceBin = "";
  let serviceBinDigest: string | null = null;
  if (harness) {
    const baseServiceEnv = buildAllowlistedVerificationEnv({
      allowEnv: binding.allow_env,
      envValues: harness.env_values,
    }).env;
    serviceEnvSorted = {};
    for (const key of Object.keys(baseServiceEnv).sort()) {
      serviceEnvSorted[key] = baseServiceEnv[key];
    }
    serviceBin = resolve(harness.start_argv[0] ?? "", baseServiceEnv.PATH);
    serviceBinDigest = computeExecutableIdentityDigest(serviceBin);
  }
  const digest = sha256Text(
    canonicalJson({
      bunVersion: Bun.version,
      platform: process.platform,
      arch: process.arch,
      argv: binding.argv ?? [],
      resolvedBin,
      resolvedBinDigest: resolvedBinDigest ?? `unhashed:${crypto.randomUUID()}`,
      env: sortedEnvValues,
      ...(harness ? { serviceHarness: harness, serviceEnv: serviceEnvSorted, serviceBin, serviceBinDigest: serviceBinDigest ?? `unhashed:${crypto.randomUUID()}` } : {}),
    }),
  );
  return { digest, executableHashed: resolvedBinDigest !== null && (!harness || serviceBinDigest !== null) };
}

/**
 * Hashes actual resolved allowlisted env VALUES (not just keys!) plus content-addressed runtime & binary identity,
 * so changing any allowlisted feature flag or replacing the runtime binary invalidates the Tree-SHA proof cache.
 */
export function computeAllowlistedEnvDigest(binding: VerificationBinding): string {
  return computeAllowlistedEnvDigestWithCacheability(binding).digest;
}

export function computeProofKey(input: {
  outcomeId: string;
  treeSha: string;
  checkerBlobsSha: string;
  verificationPlanSha: string;
  allowlistedEnvDigest: string;
}): string {
  return sha256Text(canonicalJson(input));
}

export function evaluateMetricConstraint(constraint: OutcomeMetricConstraint, value: number): boolean {
  switch (constraint.operator) {
    case "<":
      return value < constraint.threshold;
    case "<=":
      return value <= constraint.threshold;
    case ">":
      return value > constraint.threshold;
    case ">=":
      return value >= constraint.threshold;
    case "==":
      return value === constraint.threshold;
  }
}

function parseXmlAttrNonNegInt(attrs: string, name: string): number | undefined {
  const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
  if (!m) return undefined;
  const raw = m[1].trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid JUnit XML attribute ${name}="${raw}" (expected non-negative integer).`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Invalid JUnit XML attribute ${name}="${raw}".`);
  }
  return n;
}

function unescapeXmlAttr(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|quot|apos|amp);/g, (full, entity: string) => {
    switch (entity) {
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return "\"";
      case "apos": return "'";
      case "amp": return "&";
      default: {
        const code = entity.startsWith("#x") ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
      }
    }
  });
}

export function parseJunitXmlReport(xml: string): ParsedStructuredReport {
  // Strip XML comments so commented-out <testcase> tags never count as executed (Finding #4)
  const stripped = xml.replace(/<!--[\s\S]*?-->/g, "");
  if (!/<testsuite(?:s)?\b/i.test(stripped)) {
    throw new Error("Malformed JUnit XML report: missing <testsuite> or <testsuites> root element.");
  }

  const executedIds: string[] = [];
  const failedIds: string[] = [];
  const skippedIds: string[] = [];
  const flakyIds: string[] = [];
  const seenOutcomes = new Map<string, { pass: number; fail: number }>();

  const caseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const match of stripped.matchAll(caseRe)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const nameMatch = attrs.match(/\bname="([^"]+)"/);
    const classMatch = attrs.match(/\bclassname="([^"]+)"/);
    const rawId = nameMatch?.[1] ?? classMatch?.[1];
    const testId = rawId ? unescapeXmlAttr(rawId) : `case-${executedIds.length + 1}`;
    const isSkipped = /<skipped\b/i.test(body);
    const isFlakyTag = /<(?:flakyFailure|flakyError|rerunFailure|rerunError)\b/i.test(body);
    const isFailed = /<(?:failure|error)\b/i.test(body);

    if (isSkipped) {
      skippedIds.push(testId);
      continue;
    }
    executedIds.push(testId);
    const tracker = seenOutcomes.get(testId) ?? { pass: 0, fail: 0 };
    if (isFailed) {
      failedIds.push(testId);
      tracker.fail++;
    } else {
      tracker.pass++;
    }
    seenOutcomes.set(testId, tracker);
    if (isFlakyTag) flakyIds.push(testId);
  }

  for (const [id, rec] of seenOutcomes.entries()) {
    if (rec.pass > 0 && rec.fail > 0 && !flakyIds.includes(id)) {
      flakyIds.push(id);
    }
  }

  // Reconcile counters PER leaf <testsuite> block (and require actual <testcase> evidence — never synthesize passing tests from headers alone, Finding #4)
  const leafSuites: Array<{ attrs: string; body: string }> = [];
  const tagRe = /<(\/?)testsuite\b([^>]*?)(\/?)>/gi;
  const suiteStack: Array<{ attrs: string; bodyStart: number; hasChildSuite: boolean }> = [];
  for (const m of stripped.matchAll(tagRe)) {
    const isClose = m[1] === "/";
    const attrs = m[2] ?? "";
    const isSelfClosing = m[3] === "/";
    const idx = m.index ?? 0;
    const endIdx = idx + m[0].length;
    if (isClose) {
      const top = suiteStack.pop();
      if (top && !top.hasChildSuite) {
        leafSuites.push({ attrs: top.attrs, body: stripped.slice(top.bodyStart, idx) });
      }
    } else if (isSelfClosing) {
      if (suiteStack.length > 0) suiteStack[suiteStack.length - 1].hasChildSuite = true;
      leafSuites.push({ attrs, body: "" });
    } else {
      if (suiteStack.length > 0) suiteStack[suiteStack.length - 1].hasChildSuite = true;
      suiteStack.push({ attrs, bodyStart: endIdx, hasChildSuite: false });
    }
  }
  if (suiteStack.length > 0) {
    throw new Error("Malformed JUnit XML report: unclosed <testsuite> element.");
  }

  for (const suite of leafSuites) {
    const t = parseXmlAttrNonNegInt(suite.attrs, "tests");
    const f = parseXmlAttrNonNegInt(suite.attrs, "failures");
    const e = parseXmlAttrNonNegInt(suite.attrs, "errors");
    const s = parseXmlAttrNonNegInt(suite.attrs, "skipped");

    let suiteCases = 0;
    let suiteFailed = 0;
    let suiteSkipped = 0;
    for (const cm of suite.body.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const body = cm[2] ?? "";
      suiteCases++;
      if (/<skipped\b/i.test(body)) suiteSkipped++;
      else if (/<(?:failure|error)\b/i.test(body)) suiteFailed++;
    }

    if (t !== undefined && t !== suiteCases) {
      throw new Error(
        `Contradictory JUnit report: testsuite header declares tests=${t}, but contains ${suiteCases} <testcase> element(s).`,
      );
    }
    if ((f ?? 0) + (e ?? 0) > suiteFailed) {
      throw new Error(
        `Contradictory JUnit report: testsuite header declares ${(f ?? 0) + (e ?? 0)} failure(s)/error(s), but <testcase> elements only show ${suiteFailed}.`,
      );
    }
    if ((s ?? 0) > suiteSkipped) {
      throw new Error(
        `Contradictory JUnit report: testsuite header declares ${s} skipped test(s), but <testcase> elements only show ${suiteSkipped}.`,
      );
    }
  }

  const executed = executedIds.length;
  const failed = failedIds.length;
  const skipped = skippedIds.length;
  const passed = Math.max(0, executed - failed);
  return {
    executed,
    passed,
    failed,
    skipped,
    flaky: flakyIds.length,
    executedIds,
    failedIds,
    skippedIds,
    flakyIds,
    metrics: {},
  };
}

function assertNonNegInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Structured report field '${field}' must be a finite non-negative integer (got ${String(value)}).`);
  }
  return value;
}

export function parseJsonSummaryReport(rawJson: string): ParsedStructuredReport {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Structured JSON report must be an object.");
  }
  const executed = assertNonNegInt(parsed.executed, "executed");
  const failed = assertNonNegInt(parsed.failed, "failed");
  const skipped = assertNonNegInt(parsed.skipped ?? 0, "skipped");
  const passed = parsed.passed !== undefined ? assertNonNegInt(parsed.passed, "passed") : Math.max(0, executed - failed);
  const flaky = assertNonNegInt(parsed.flaky ?? 0, "flaky");

  if (passed + failed !== executed) {
    throw new Error(`Inconsistent report counts: passed (${passed}) + failed (${failed}) != executed (${executed}).`);
  }

  const parseIdList = (raw: unknown, field: string): string[] => {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new Error(`Structured report field '${field}' must be an array of strings.`);
    const ids = raw.map((x) => {
      if (typeof x !== "string" || !x.trim()) {
        throw new Error(`Structured report field '${field}' must contain only non-empty strings.`);
      }
      return x;
    });
    if (new Set(ids).size !== ids.length) {
      throw new Error(`Structured report field '${field}' contains duplicate test IDs.`);
    }
    return ids;
  };

  const executedIds = parseIdList(parsed.executedIds, "executedIds");
  const failedIds = parseIdList(parsed.failedIds, "failedIds");
  const skippedIds = parseIdList(parsed.skippedIds, "skippedIds");
  const flakyIds = parseIdList(parsed.flakyIds, "flakyIds");

  if (executedIds.length > executed) {
    throw new Error(`Inconsistent report: executedIds (${executedIds.length}) exceeds executed (${executed}).`);
  }
  if (failedIds.length > failed) {
    throw new Error(`Inconsistent report: failedIds (${failedIds.length}) exceeds failed (${failed}).`);
  }
  if (skippedIds.length > skipped) {
    throw new Error(`Inconsistent report: skippedIds (${skippedIds.length}) exceeds skipped (${skipped}).`);
  }
  if (failedIds.length > 0 && failed === 0) {
    throw new Error(`Inconsistent report: failedIds is non-empty (${failedIds.length}) while failed=0.`);
  }
  if (skippedIds.length > 0 && skipped === 0) {
    throw new Error(`Inconsistent report: skippedIds is non-empty (${skippedIds.length}) while skipped=0.`);
  }

  const metrics: Record<string, number> = {};
  if (parsed.metrics && typeof parsed.metrics === "object" && !Array.isArray(parsed.metrics)) {
    for (const [k, v] of Object.entries(parsed.metrics as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) metrics[k] = v;
    }
  }

  return {
    executed,
    passed,
    failed,
    skipped,
    flaky: Math.max(flaky, flakyIds.length),
    executedIds,
    failedIds,
    skippedIds,
    flakyIds,
    metrics,
  };
}

function restorePinnedCheckers(rootDir: string, verifyWorktree: string, pinned: PinnedCheckerBlob[]): void {
  for (const item of pinned) {
    const dest = resolveConfinedNoSymlink(verifyWorktree, item.path, "pinned_checkers");
    const blobProc = runCommand(["git", "cat-file", "blob", item.blob_sha], { cwd: rootDir });
    if (blobProc.exitCode !== 0) {
      throw new RunError(
        "environment",
        `Cannot restore pinned checker blob ${item.blob_sha} for '${item.path}': ${new TextDecoder().decode(blobProc.stderr)}`,
      );
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, blobProc.stdout);
  }
}

/**
 * Independent Outcome Verification Engine (E7 + Content-Addressed Tree-SHA Proof Cache).
 *
 * Each uncached outcome runs in its own fresh detached git worktree at exact `candidateSha`,
 * restores pinned checker blobs safely (no symlinks/traversal), deletes any pre-existing report file
 * before execution, parses validated structured reports with exact ID matching & flake detection,
 * and reuses cached passing proofs only when treeSha, pinned checkers, plan, and resolved env values match.
 */
export async function verifyCandidateOutcomes(opts: VerifyCandidateOptions): Promise<VerifyCandidateResult> {
  const now = opts.now ?? (() => new Date());
  const treeSha = resolveTreeSha(opts.rootDir, opts.candidateSha);
  const intentById = new Map<string, GoalOutcomeIntent>(opts.spec.expected_outcomes.map((o) => [o.id, o]));

  const { outcomeIds } = opts;
  const unbound = outcomeIds?.filter((id) => !opts.plan.bindings.some((b) => b.outcome_id === id)) ?? [];
  if (outcomeIds?.length === 0) throw new RunError("settings", "Nothing was verified: no outcome was named.");
  if (unbound.length > 0) throw new RunError("settings", `Nothing was verified: verification_plan.yaml does not say how to prove ${unbound.join(", ")}.`);
  const bindings = outcomeIds ? opts.plan.bindings.filter((b) => outcomeIds.includes(b.outcome_id)) : opts.plan.bindings;

  const proofs: OutcomeProofRecord[] = [];
  const failedOutcomes: string[] = [];
  const inconclusiveOutcomes: string[] = [];
  const awaitingApprovalOutcomes: string[] = [];

  const pendingBindings: Array<{
    intent: GoalOutcomeIntent;
    binding: VerificationBinding;
    proofKey: string;
    checkerBlobsSha: string;
    allowlistedEnvDigest: string;
  }> = [];

  for (const binding of bindings) {
    const intent = intentById.get(binding.outcome_id);
    if (!intent) {
      throw new RunError("settings", `Verification binding '${binding.outcome_id}' not found in goal.yaml.`);
    }
    const checkerBlobsSha = computeCheckerBlobsSha(binding.pinned_checkers);
    const envDigestInfo = computeAllowlistedEnvDigestWithCacheability(binding);
    const allowlistedEnvDigest = envDigestInfo.digest;
    const proofKey = computeProofKey({
      outcomeId: binding.outcome_id,
      treeSha,
      checkerBlobsSha,
      verificationPlanSha: opts.verificationPlanSha,
      allowlistedEnvDigest,
    });

    if (binding.verification_kind === "human_signoff") {
      const baseQuery = {
        goalId: opts.spec.id,
        runId: opts.runId,
        gateId: `outcome:${binding.outcome_id}`,
        groupId: opts.groupId ?? null,
        planRevision: opts.planRevision,
        specSha: opts.specSha,
        verificationPlanSha: opts.verificationPlanSha,
        ...(opts.executionPlanSha !== undefined ? { executionPlanSha: opts.executionPlanSha } : {}),
      };
      const directApproval = opts.store.hasCurrentApproval({
        ...baseQuery,
        candidateSha: opts.candidateSha,
        ...(opts.verifiedBaseSha !== undefined ? { verifiedBaseSha: opts.verifiedBaseSha } : {}),
      });
      // Carry over pre-merge human_signoff ONLY when post-merge merged commit has the EXACT same treeSha (Slice 4)
      const carriedApproval =
        !directApproval &&
        opts.priorVerifiedCandidateSha &&
        opts.priorVerifiedTreeSha &&
        opts.priorVerifiedTreeSha === treeSha
          ? opts.store.hasCurrentApproval({
              ...baseQuery,
              candidateSha: opts.priorVerifiedCandidateSha,
            })
          : null;
      const approval = directApproval ?? carriedApproval;
      if (approval) {
        const rec: OutcomeProofRecord = {
          proofKey,
          outcomeId: binding.outcome_id,
          candidateSha: opts.candidateSha,
          treeSha,
          checkerBlobsSha,
          verificationPlanSha: opts.verificationPlanSha,
          allowlistedEnvDigest,
          verdict: "PASS",
          testsExecuted: 1,
          testsPassed: 1,
          testsFailed: 0,
          testsSkipped: 0,
          metricValue: null,
          reusedFromCache: Boolean(carriedApproval),
          summary: carriedApproval
            ? `Human sign-off carried over on identical tree from ${approval.actor} at ${approval.approvedAt}.`
            : `Human sign-off approved by ${approval.actor} at ${approval.approvedAt}.`,
          details: { approvalId: approval.id, actor: approval.actor, carriedOver: Boolean(carriedApproval) },
          verifiedAt: approval.approvedAt,
        };
        opts.store.saveProof(rec);
        proofs.push(rec);
      } else {
        awaitingApprovalOutcomes.push(binding.outcome_id);
      }
      continue;
    }

    const cacheable =
      !opts.noProofCache &&
      envDigestInfo.executableHashed &&
      intent.cacheable_by_tree !== false &&
      // A service has a port, a clock and a state of its own, so its proofs are reused only when the plan says so
      (binding.service_harness ? binding.cacheable_by_tree === true : binding.cacheable_by_tree !== false);

    if (cacheable) {
      const cached = opts.store.getCachedProof(proofKey);
      if (cached && cached.verdict === "PASS") {
        proofs.push({ ...cached, candidateSha: opts.candidateSha, reusedFromCache: true });
        continue;
      }
    }

    pendingBindings.push({ intent, binding, proofKey, checkerBlobsSha, allowlistedEnvDigest });
  }

  const topRes = runGit(["rev-parse", "--show-toplevel"], opts.rootDir);
  const relSubdir =
    topRes.ok && topRes.stdout
      ? path.relative(fs.realpathSync(topRes.stdout), fs.realpathSync(opts.rootDir))
      : "";

  // Fresh isolated detached worktree PER outcome binding (zero cross-outcome contamination!)
  for (const item of pendingBindings) {
    const { intent, binding, proofKey, checkerBlobsSha, allowlistedEnvDigest } = item;
    const wtRoot = path.join(
      resolveWorktreesDir(),
      `verify-${opts.spec.id}-${binding.outcome_id.replace(/[^a-z0-9._-]+/gi, "-")}-${crypto.randomBytes(4).toString("hex")}`,
    );
    opts.governor?.assertDiskHeadroom(opts.rootDir);
    // As `withDetachedCheckout` does it: exactly the files of the commit, whatever hooks and sparse checkout the project has
    const add = runGit([...WITHOUT_HOOKS, "-c", "core.sparseCheckout=false", "worktree", "add", "--detach", wtRoot, opts.candidateSha], opts.rootDir);
    if (!add.ok) {
      throw new RunError("environment", `Failed to create detached verification worktree at ${opts.candidateSha}: ${add.stderr}`);
    }

    const verifyCwd =
      relSubdir && !relSubdir.startsWith("..") && !path.isAbsolute(relSubdir)
        ? resolveConfinedNoSymlink(wtRoot, relSubdir, "verification subdir")
        : fs.realpathSync(wtRoot);

    try {
      if (binding.pinned_checkers && binding.pinned_checkers.length > 0) {
        restorePinnedCheckers(opts.rootDir, verifyCwd, binding.pinned_checkers);
      }

      // Remove any pre-existing/committed reporter artifact BEFORE running so a silent command cannot consume stale files
      let confinedReportPath: string | null = null;
      if (binding.reporter && binding.reporter.kind !== "none") {
        confinedReportPath = resolveConfinedNoSymlink(verifyCwd, binding.reporter.output_path, "reporter.output_path");
        fs.rmSync(confinedReportPath, { force: true });
        fs.mkdirSync(path.dirname(confinedReportPath), { recursive: true });
      }

      const argv = binding.argv ?? [];
      const forbiddenRecordFlag = findPlanRecordingFlag(argv);
      if (forbiddenRecordFlag) {
        const proof: OutcomeProofRecord = {
          proofKey,
          outcomeId: binding.outcome_id,
          candidateSha: opts.candidateSha,
          treeSha,
          checkerBlobsSha,
          verificationPlanSha: opts.verificationPlanSha,
          allowlistedEnvDigest,
          verdict: "FAIL",
          testsExecuted: 0,
          testsPassed: 0,
          testsFailed: 0,
          testsSkipped: 0,
          metricValue: null,
          reusedFromCache: false,
          summary: `Verification binding '${binding.outcome_id}' cannot self-authorize recording flag '${forbiddenRecordFlag}'. Remove it from verification_plan.yaml and use the operator flag --record-evidence instead.`,
          details: { forbiddenRecordFlag, reasons: [`Forbidden plan-supplied recording flag '${forbiddenRecordFlag}'`] },
          verifiedAt: now().toISOString(),
        };
        opts.store.saveProof(proof);
        proofs.push(proof);
        failedOutcomes.push(binding.outcome_id);
        continue;
      }
      const harness = binding.service_harness;
      // After the checkers were restored, and before anything runs: it throws when the file leads somewhere else
      const truthMap = harness || binding.verification_kind === "qa_browser" || binding.verification_kind === "data_reconcile" ? truthMapFile(verifyCwd) : null;
      const planEnv = buildAllowlistedVerificationEnv({ allowEnv: binding.allow_env, envValues: binding.env_values }).env;
      // Not in the proof key: it changes with the load of the computer, and only how fast the check is
      const concurrencyEnv: Record<string, string> =
        opts.governor && planEnv.SDD_TEST_CONCURRENCY === undefined ? { SDD_TEST_CONCURRENCY: String(opts.governor.recommendedConcurrency(opts.rootDir, 4)) } : {};
      const runCheck = (checkArgv: string[], envValues: Record<string, string> = {}, timeoutMs = opts.timeoutMs) =>
        runArgvAllowlisted(verifyCwd, checkArgv, {
          allowEnv: binding.allow_env,
          envValues: { ...concurrencyEnv, ...envValues, ...(truthMap ? { SDD_TRUTH_MAP_PATH: truthMap } : {}) },
          timeoutMs,
          rootDir: opts.rootDir,
          goalId: opts.spec.id,
        });
      const inName = (text: string) => text.replace(/[^a-z0-9._-]+/gi, "-");
      const serviceLogFor = (suffix = "") => path.join(opts.store.stateDir, "logs", `service-${inName(opts.spec.id)}-${inName(binding.outcome_id)}-${inName(now().toISOString())}${suffix}.log`);
      /** Runs a command next to a service of its own. */
      const runWithService = (service: NonNullable<typeof harness>, logPath: string, checkArgv: string[], timeoutMs?: number) => {
        const { env } = buildAllowlistedVerificationEnv({ allowEnv: binding.allow_env });
        return withServiceHarness({ spec: service, cwd: verifyCwd, env, logPath, governor: opts.governor }, ({ port, readinessUrl }) =>
          runCheck(checkArgv.map((arg) => substitutePort(arg, port)), {
            ...Object.fromEntries(Object.entries(binding.env_values ?? {}).map(([name, value]) => [name, substitutePort(value, port)])),
            [service.port_env ?? "PORT"]: String(port),
            SDD_SERVICE_PORT: String(port),
            SDD_SERVICE_URL: readinessUrl ? new URL(readinessUrl).origin : `http://127.0.0.1:${port}`,
            ...(readinessUrl ? { SDD_SERVICE_READINESS_URL: readinessUrl } : {}),
          }, timeoutMs),
        );
      };
      const startedAt = performance.now();
      let serviceLog: string | null = null;
      let serviceError: ServiceHarnessError | null = null;
      let runRes: AllowlistedArgvRunResult;
      if (!harness) {
        runRes = await runCheck(argv, binding.env_values);
      } else {
        serviceLog = serviceLogFor();
        try {
          runRes = await runWithService(harness, serviceLog, argv);
        } catch (err) {
          if (!(err instanceof ServiceHarnessError)) throw err;
          // A candidate whose service does not start is a finding about the candidate. 126: the check itself never ran
          serviceError = err;
          runRes = { ok: false, exitCode: 126, stdout: "", stderr: err.message, durationMs: Math.round(performance.now() - startedAt), timedOut: err.timedOut, missingBinary: false, envKeysUsed: [] };
        }
      }

      let report: ParsedStructuredReport | null = null;
      let reportError: string | null = null;
      if (binding.reporter && binding.reporter.kind !== "none" && confinedReportPath) {
        // Re-check symlink safety after execution before reading
        const checkedPath = resolveConfinedNoSymlink(verifyCwd, binding.reporter.output_path, "reporter.output_path");
        if (!fs.existsSync(checkedPath)) {
          reportError = `Structured reporter artifact missing at '${binding.reporter.output_path}'.`;
        } else {
          try {
            const raw = fs.readFileSync(checkedPath, "utf8");
            report =
              binding.reporter.kind === "json-summary"
                ? parseJsonSummaryReport(raw)
                : parseJunitXmlReport(raw);
          } catch (err) {
            reportError = `Failed to parse ${binding.reporter.kind} report: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      }

      const minTests =
        binding.min_tests_executed ??
        intent.min_tests_executed ??
        (binding.verification_kind === "test" ||
        binding.verification_kind === "qa_browser" ||
        binding.verification_kind === "metric" ||
        binding.verification_kind === "data_reconcile"
          ? 1
          : 0);

      const testsExecuted = report ? report.executed : binding.verification_kind === "command" && runRes.ok ? 1 : 0;
      const testsPassed = report ? report.passed : binding.verification_kind === "command" && runRes.ok ? 1 : 0;
      const testsFailed = report ? report.failed : runRes.ok ? 0 : 1;
      const testsSkipped = report ? report.skipped : 0;
      const testsFlaky = report ? report.flaky : 0;

      const reasons: string[] = [];
      let flakyDetected = testsFlaky > 0;
      if (runRes.timedOut) reasons.push("Verification command timed out.");
      if (runRes.missingBinary) reasons.push(`Verification binary not found (${argv[0] ?? ""}).`);
      if (!runRes.ok) reasons.push(`Command exited with code ${runRes.exitCode}.`);
      if (reportError) reasons.push(reportError);
      if (minTests > 0 && testsExecuted < minTests) {
        reasons.push(`Executed ${testsExecuted} test(s), below required minimum ${minTests}.`);
      }
      if (testsFailed > 0) reasons.push(`${testsFailed} test(s) failed.`);
      if (testsSkipped > 0) reasons.push(`${testsSkipped} required test(s) were skipped.`);
      if (testsFlaky > 0) reasons.push(`${testsFlaky} flaky test(s) detected (${report?.flakyIds.join(", ") || "flaky"}).`);

      // Exact test ID matching (never substring matching!)
      if (binding.test_ids && binding.test_ids.length > 0) {
        if (!report) {
          reasons.push("Exact test_ids required but no structured reporter was configured.");
        } else {
          const executedSet = new Set(report.executedIds);
          const failedSet = new Set(report.failedIds);
          const skippedSet = new Set(report.skippedIds);
          const flakySet = new Set(report.flakyIds);
          for (const reqId of binding.test_ids) {
            if (!executedSet.has(reqId)) reasons.push(`Required test ID '${reqId}' did not execute (exact match required).`);
            if (failedSet.has(reqId)) reasons.push(`Required test ID '${reqId}' failed.`);
            if (skippedSet.has(reqId)) reasons.push(`Required test ID '${reqId}' was skipped.`);
            if (flakySet.has(reqId)) {
              flakyDetected = true;
              reasons.push(`Required test ID '${reqId}' was flaky.`);
            }
          }
        }
      }

      let metricValue: number | null = null;
      const metricRule = binding.metric ?? intent.metric;
      if (metricRule) {
        const val = report?.metrics[metricRule.metric];
        if (val === undefined) {
          reasons.push(`Required metric '${metricRule.metric}' missing from structured report.`);
        } else {
          metricValue = val;
          if (!evaluateMetricConstraint(metricRule, val)) {
            reasons.push(
              `Metric '${metricRule.metric}'=${val}${metricRule.unit ? ` ${metricRule.unit}` : ""} failed constraint ${metricRule.operator} ${metricRule.threshold}.`,
            );
          }
        }
      }

      // All the others only follow from it
      if (serviceError) reasons.splice(0, reasons.length, serviceError.message);

      const verdict: OutcomeProofRecord["verdict"] =
        reasons.length === 0 ? "PASS" : runRes.timedOut || flakyDetected ? "INCONCLUSIVE" : "FAIL";

      const proof: OutcomeProofRecord = {
        proofKey,
        outcomeId: binding.outcome_id,
        candidateSha: opts.candidateSha,
        treeSha,
        checkerBlobsSha,
        verificationPlanSha: opts.verificationPlanSha,
        allowlistedEnvDigest,
        verdict,
        testsExecuted,
        testsPassed,
        testsFailed,
        testsSkipped,
        metricValue,
        reusedFromCache: false,
        summary: verdict === "PASS" ? `PASS (${testsPassed}/${testsExecuted} executed)` : reasons.join(" "),
        details: {
          exitCode: runRes.exitCode,
          durationMs: runRes.durationMs,
          stdoutTail: runRes.stdout.slice(-2000),
          stderrTail: runRes.stderr.slice(-2000),
          reasons,
          flaky: testsFlaky,
          ...(serviceLog ? { serviceLog } : {}),
          ...(serviceError ? { serviceFailed: true } : {}),
        },
        verifiedAt: now().toISOString(),
      };

      opts.store.saveProof(proof);
      // The verdict is saved and stands. What follows only adds to the details where the failure can be seen
      const mode = opts.recordEvidence ?? "off";
      const { isEscalation = false } = opts;
      const isWanted = mode === "on_ui_failure" || (mode === "on_escalation" && (typeof isEscalation === "function" ? isEscalation(binding.outcome_id) : isEscalation));
      if (mode !== "off" && isWanted && verdict === "FAIL" && binding.verification_kind === "qa_browser" && !serviceError && !runRes.missingBinary) {
        const evidence: CapturedEvidence = await captureFailureEvidence({
          store: opts.store, runId: opts.runId, goalId: opts.spec.id, groupId: opts.groupId ?? null, mode, binding, clusterFingerprint: rootCauseOfProof(proof).fingerprint, cwd: verifyCwd, timeoutMs: opts.timeoutMs,
          run: (checkArgv, timeoutMs) => (harness ? runWithService(harness, serviceLogFor("-recording"), checkArgv, timeoutMs) : runCheck(checkArgv, binding.env_values, timeoutMs)),
        });
        proof.details = { ...proof.details, evidence };
        opts.store.saveProof(proof);
        opts.onEvent?.(
          evidence.captured
            ? `[EVIDENCE] The failure of outcome '${binding.outcome_id}' was recorded: ${evidence.artifactPath}. ${evidence.disclaimer}`
            : `[EVIDENCE] The failure of outcome '${binding.outcome_id}' was not recorded (${evidence.reason}).`,
        );
      }
      proofs.push(proof);
      if (verdict === "FAIL") failedOutcomes.push(binding.outcome_id);
      if (verdict === "INCONCLUSIVE") inconclusiveOutcomes.push(binding.outcome_id);
    } finally {
      runGit(["worktree", "remove", "--force", wtRoot], opts.rootDir);
      if (fs.existsSync(wtRoot)) fs.rmSync(wtRoot, { recursive: true, force: true });
    }
  }

  const status: VerifyCandidateResult["status"] =
    failedOutcomes.length > 0
      ? "FAILED"
      : inconclusiveOutcomes.length > 0
        ? "INCONCLUSIVE"
        : awaitingApprovalOutcomes.length > 0
          ? "WAITING_FOR_HUMAN"
          : "VERIFIED";

  return {
    ok: status === "VERIFIED",
    status,
    candidateSha: opts.candidateSha,
    treeSha,
    proofs,
    failedOutcomes,
    inconclusiveOutcomes,
    awaitingApprovalOutcomes,
  };
}
