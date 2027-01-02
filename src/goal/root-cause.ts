import { redactSecrets, redactSensitiveText } from "../factory/ui-model.ts";
import { isValidHumanActor } from "../guardrails.ts";
import { isRunOfProject, readRecentToolRunsReadonly, repoRelativeDir } from "../run-evidence.ts";
import { decodeObserverHint, SELF_ARTIFACT_KEY } from "./engines/artifacts.ts";
import { type GoalStoreRead, type GoalStoreSnapshot, readGoalStoreSnapshot } from "./readonly-store.ts";
import { loadGoalBundle, loadGoalSpecOnly, sha256Text } from "./spec.ts";
import { artifactDigestsOf, type GoalStore, hasExpired, type SettledFindingInput } from "./store.ts";
import type {
  EscalationDossier,
  EscalationDossierGroup,
  FailureLayer,
  GoalApprovalRecord,
  GoalFrictionMetadata,
  GoalGroupRecord,
  GoalRunRecord,
  GoalStatus,
  OutcomeProofRecord,
  PreventableAt,
  RootCauseCategory,
  RootCauseCluster,
  RootCauseFingerprint,
  VerificationKind,
} from "./types.ts";

// --- What a failure is about ------------------------------------------------------------------------------------------

export interface RootCauseInput {
  summary?: string;
  detail?: string;
  stderr?: string;
  stdout?: string;
  /** A `ProblemCode`, or the `deliveryProblemCode` of a group. */
  problemCode?: string | null;
  verificationKind?: string | null;
  exitCode?: number | null;
}

/** Of each text the beginning and the end: the first error is at one of them. Redacted first, because a cut can take a secret away from its name. */
const MAX_TEXT_CHARS = 8_000;
const MAX_LINE_CHARS = 1_000;
const MAX_SIGNATURE_CHARS = 300;

const boundedText = (text: string | undefined): string => {
  const redacted = redactSecrets(text ?? "");
  const short = redacted.length <= MAX_TEXT_CHARS ? redacted : `${redacted.slice(0, MAX_TEXT_CHARS / 2)}\n${redacted.slice(-MAX_TEXT_CHARS / 2)}`;
  return short.split(/\r?\n/).map((line) => line.slice(0, MAX_LINE_CHARS)).join("\n");
};

/** The text without what is different in every run: times, ids, ports, folders and places in a file. Other numbers stay, because they can be the finding. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b\d{4}-\d\d-\d\d[t ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:z|[+-]\d\d:?\d\d)?/g, "<time>")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<id>")
    // The folder of a checkout, wherever it is, so that only the path inside it is left
    .replace(/(?:\/[^\s/'"`()]+)*\/(?:verify|goal|lane|sdd)-[\w.-]{1,120}?-[0-9a-f]{4,64}\//g, "")
    .replace(/\bverify-[\w.-]{1,120}?-[0-9a-f]{4,64}\b/g, "<checkout>")
    .replace(/(?:\/private)?(?:\/var\/folders\/[^\s/'"`()]+\/[^\s/'"`()]+\/t|\/tmp)(?:\/[^\s/'"`():,]+)?/g, "<tmp>")
    .replace(/\/(?:users|home)\/[^\s/'"`()]+/g, "<home>")
    .replace(/\b(?:[0-9a-f]{32,64}|(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,31})\b/g, "<sha>")
    .replace(/(?:\b(?:127\.0\.0\.1|localhost|0\.0\.0\.0)|\[::1?\]):\d+/g, "localhost:<port>")
    .replace(/\(\d+,\d+\)|(?<=[\w)>]):\d+:\d+\b|(?<=\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|sql|vue|svelte)):\d+\b/g, "")
    .replace(/\blines? \d+(?:[-:]\d+)?\b/g, "line <n>")
    .replace(/\$\d+(?:\.\d+)?/g, "<usd>")
    .replace(/#\d+\b/g, "#<n>")
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|minutes?)\b/g, "<duration>")
    .replace(/\b\d+\/\d+\b/g, "<n>/<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SIGNATURE_CHARS);
}

/** What a diagnostic says, and whether that is enough to know the cause. */
interface Diagnosis {
  category: RootCauseCategory;
  signature: string;
  exact: boolean;
}
type Rule = (text: string) => Diagnosis | null;

/** The part of a line that matches. It is the whole diagnostic, so the same one is the same cause. */
const says = (category: RootCauseCategory, pattern: RegExp): Rule => (text) => {
  const found = pattern.exec(text)?.[0];
  return found ? { category, signature: found, exact: true } : null;
};

const typeScriptError: Rule = (text) => {
  // `src/a.ts(3,5): error TS2322: ...` and `src/a.ts:3:5 - error TS2322: ...` are the same
  const line = /^.*\bTS\d{3,5}\b.*$/m.exec(text)?.[0];
  return line ? { category: "compiler", signature: line.replace(/[:\s-]*\berror\s+(?=TS\d)/i, " "), exact: true } : null;
};

const ROUTE = String.raw`(?:https?:\/\/[^\s/"'<>]+)?\/[^\s"'<>),]*`;
const FAILED_STATUS = String.raw`\b([45]\d\d)\b(?!\s*m?s\b)`;
const METHOD_ROUTE_STATUS = new RegExp(String.raw`\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(${ROUTE})"?(?:\s+HTTP\/[\d.]+"?)?[^\n\d]{0,60}${FAILED_STATUS}`, "i");
const STATUS_ROUTE = new RegExp(String.raw`\b(?:HTTP(?:\/[\d.]+)?|status(?:[ _-]?code)?)[^\w\n]{1,5}${FAILED_STATUS}[^\n]{0,60}?[\s"'(](${ROUTE})`, "i");
const ROUTE_STATUS = new RegExp(String.raw`(?:^|[\s"'(])(${ROUTE})[^\n\d]{0,40}?\b(?:HTTP|status(?:[ _-]?code)?|returned|responded|answered|failed)[^\n\d]{0,20}${FAILED_STATUS}`, "im");

const httpStatus: Rule = (text) => {
  const [, method = "", route = "", status = ""] = METHOD_ROUTE_STATUS.exec(text) ?? [];
  const other = route ? null : STATUS_ROUTE.exec(text);
  const last = route || other ? null : ROUTE_STATUS.exec(text);
  const [at, code] = route ? [route, status] : other ? [other[2], other[1]] : last ? [last[1], last[2]] : [];
  if (!at) return null;
  const local = at.replace(/^https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\])(?::\d+)?/i, "");
  // Not the query: it has values of one request. Nor the number of one record
  const name = local.replace(/[?#].*$/, "").replace(/\/\d+(?=\/|$)/g, "/<n>").replace(/[.:]+$/, "");
  return { category: "http", signature: `http ${code} ${method} ${name || "/"}`, exact: true };
};

const connection: Rule = (text) => {
  const [, code, host = "", port = ""] = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT)\b[ \t]*(?:([\w.-]+|\[[0-9a-f:]+\]):(\d+))?/i.exec(text) ?? [];
  if (!code) {
    const line = /^.*\b(?:fetch failed|socket hang up)\b.*$/im.exec(text)?.[0];
    return line ? { category: "http", signature: line, exact: false } : null;
  }
  // Any service of a check gets a free port of this computer, so nobody can tell which one it was
  const isNamed = host !== "" && !/^(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\])$/i.test(host);
  return { category: "http", signature: `${code} ${host ? `${host}:${port}` : ""}`, exact: isNamed };
};

/** The test that failed, as the usual reporters name it, or else its file. */
function failedTest(text: string): string {
  const named = /^\s*(?:\(fail\)|✗|✕|●|×)\s+(.+?)(?:\s+\[[\d.]+\s?m?s\])?\s*$/m.exec(text)?.[1];
  return named ?? /[\w./-]+[._](?:test|spec)\.\w+|\btest_\w+\.py/.exec(text)?.[0].split("/").at(-1) ?? "";
}
/** So common that two failures with the same ones have nothing to do with each other. */
const isTrivial = (value: string): boolean => /^(?:true|false|null|undefined|nil|none|nan|-?[01]|""|''|\[\]|\{\})?$/i.test(value.trim().replace(/[.,;]$/, ""));

const mismatch: Rule = (text) => {
  const lines = /^[ \t]*Expected(?: [\w ]{1,20})?:[ \t]*(.+)\n(?:.*\n){0,3}?[ \t]*(?:Received|Actual|Got)(?: [\w ]{1,20})?:[ \t]*(.+)$/im.exec(text);
  const [, expected, received] = lines ?? /\bexpected:?[ \t]+(\S.{0,200}?),?[ \t]+(?:but[ \t]+)?(?:received|got|actual):?[ \t]+(\S.{0,200})/i.exec(text) ?? [];
  if (expected === undefined || received === undefined) return null;
  const matcher = /\bexpect\(received\)[.\w]*\([^)\n]{0,40}\)/.exec(text)?.[0] ?? "";
  const test = failedTest(text);
  return { category: "assertion", signature: `${test} ${matcher} expected ${expected} received ${received}`, exact: test !== "" || !(isTrivial(expected) && isTrivial(received)) };
};

const metric: Rule = (text) => {
  // Without the value: it is another one every time
  const line = /\bmetric '[^'\n]+'(?: missing|=.*? failed constraint).*/i.exec(text)?.[0];
  return line ? { category: "assertion", signature: line.replace(/'=.*? failed/, "' failed"), exact: true } : null;
};

/** In this order: what does not compile, or a tool that is missing, also makes tests fail, and not the other way round. */
const RULES: Rule[] = [
  typeScriptError,
  says("compiler", /\b(?:SyntaxError|ParseError|CompileError|ImportError|ModuleNotFoundError)\b\s*:\s*\S.{2,}/),
  says("compiler", /\b(?:Cannot find (?:module|package)|Module not found|Could not resolve)\b:?.{3,}/i),
  says("environment", /\b(?:spawn|posix_spawn)\s+\S+\s+ENOENT\b|\bExecutable not found\b.{2,}|\bbinary not found\b.{2,}|\S+: command not found\b|\bcommand not found: \S+/i),
  says("environment", /\b(?:EACCES|EPERM|EROFS|EADDRINUSE)\b.{3,}/),
  says("environment", /\bENOSPC\b|\bno space left on device\b|\bENOMEM\b|\bOOM[- ]?killed\b|\b(?:heap )?out of memory\b/i),
  says("environment", /\brate[- ]limit(?:ed)?\b.*(?:exceeded|reached|hit)\b/i),
  httpStatus,
  connection,
  says("assertion", /\bAssertionError\b[^:\n]{0,40}:\s*\S.{2,}/),
  mismatch,
  says("runtime", /\b(?!Error\b)[A-Z][A-Za-z]*(?:Error|Exception|Rejection)\b\s*:\s*\S.{2,}/),
  says("runtime", /\bpanic(?:ked at)?\b:?\s*\S.{2,}/),
  says("assertion", /\bRequired test ID '[^'\n]+' \w+[^.\n]*/),
  metric,
];

/** Without a diagnostic only the words say what it may be about. */
const HINTS: Array<[RootCauseCategory, RegExp]> = [
  ["compiler", /\b(?:SyntaxError|ParseError|CompileError|ImportError)\b|\b(?:build|compilation) failed\b|\btsc\b|\bdoes not compile\b/i],
  ["environment", /\bE(?:NOENT|ACCES|PERM|NOSPC|NOMEM)\b|\bsandbox|\bvendor[- ]limit\b|\brate[- ]limit|\bgit worktree\b|\bbudget (?:is |was )?(?:exceeded|exhausted|reached|used up)\b|\bexhausted its budget\b/i],
  ["http", /\bECONN(?:REFUSED|RESET)\b|\bETIMEDOUT\b|\bfetch failed\b|\breadiness\b|\bnot ready\b|\bbefore it was ready\b|\bCORS\b|\bsocket hang up\b|\b(?:HTTP(?:\/[\d.]+)?|status(?: ?code)?)\W{1,5}[45]\d\d\b|\b[45]\d\d (?:Internal Server Error|Not Found|Bad (?:Gateway|Request)|Service Unavailable|Gateway Timeout|Unauthorized|Forbidden)\b/i],
  ["assertion", /\bexpect\(|\bAssertionError\b|\bExpected\b[\s\S]{0,200}\bReceived\b|\btoBe\(|\btoEqual\(|\bmetric\b.{0,80}\b(?:threshold|constraint)\b|\bmin_tests_executed\b|\btest_ids\b|\bskipped\b|\b0 tests? executed\b|\bExecuted \d+ test|\btest(?:\(s\)|s)? failed\b/i],
];

/** They say by themselves what happened. The others (`outcome-failed`, `check-failed`) only say where. */
const SPECIFIC_CODES = new Set(["out-of-scope", "merge-refused", "secret-leak", "decision-restored", "input-drift", "oversize", "plan", "tasks-collided", "oss-unapproved", "no-change", "settings"]);
/** A pull request that is closed or goes somewhere else. Whose text is about something else is not one of them. */
const isDeliveryCode = (code: string): boolean => /^[A-Z][A-Z_]+$/.test(code) && !code.startsWith("OUTCOME_") && code !== "DELIVERY_ERROR";
const IS_OVERSIZE = /\bcumulativeDiffBudget exceeded\b|\bgate_group_oversize\b|\blarger than a small fix\b/;

function diagnose(input: RootCauseInput): Diagnosis {
  const texts = [input.summary, input.detail, input.stderr, input.stdout].map(boundedText);
  const text = texts.filter(Boolean).join("\n");
  const code = input.problemCode ?? "";
  /** The first text that says anything, and how the output of the program ended. */
  const words = [texts[0].trim() || texts[1].trim(), texts[2].trim().split("\n").at(-1) || texts[3].trim().split("\n").at(-1)].filter(Boolean).join(" | ");

  // A code is set where the problem happens, so it is believed before any text
  if (code === "oversize" || IS_OVERSIZE.test(text)) return { category: "runtime", signature: "oversize", exact: true };
  if (code === "budget") return { category: "environment", signature: "budget", exact: true };
  if (code === "vendor-limit") return { category: "environment", signature: `vendor-limit ${words}`, exact: true };
  if (code === "environment") return RULES.map((rule) => rule(text)).find((found) => found?.category === "environment") ?? { category: "environment", signature: words, exact: false };
  if (SPECIFIC_CODES.has(code) || isDeliveryCode(code)) return { category: "runtime", signature: `${code} ${words}`, exact: true };

  for (const rule of RULES) {
    const found = rule(text);
    if (found) return found;
  }
  if (input.exitCode === 126 || input.exitCode === 127) return { category: "environment", signature: words, exact: false };
  if (input.verificationKind === "qa_browser" && /\b[45]\d\d\b/.test(text)) return { category: "http", signature: words, exact: false };
  const hinted = HINTS.find(([, pattern]) => pattern.test(text))?.[0] ?? (input.verificationKind === "metric" ? "assertion" : "runtime");
  return { category: hinted, signature: words, exact: false };
}

const BY_CATEGORY: Record<RootCauseCategory, PreventableAt> = { assertion: "spec", compiler: "guard", environment: "runtime", http: "runtime", runtime: "runtime" };

/** Where it is cheapest to notice this kind of failure. A default: a person or a later review may know better. */
function preventableAtOf(input: RootCauseInput, { category }: Diagnosis): PreventableAt {
  const code = input.problemCode ?? "";
  const text = [input.summary, input.detail].filter(Boolean).join("\n").slice(0, MAX_TEXT_CHARS);
  if (["input-drift", "oversize", "plan", "tasks-collided", "oss-unapproved", "settings", "BASE_REFRESH_LIMIT"].includes(code) || IS_OVERSIZE.test(text)) return "plan";
  if (["out-of-scope", "merge-refused", "secret-leak", "decision-restored"].includes(code) || isDeliveryCode(code) || /\bsecret[- _]leak/i.test(text)) return "guard";
  if (code === "weakened" || code === "pin" || /\bweaken(?:s|ed|ing)?\b|\bpinned (?:checkers?|files?|verification)\b|\b0 tests\b|\bExecuted 0 test|\bdid not execute\b/i.test(text)) return "checker";
  if (category === "environment") return "runtime";
  if (/\bacceptance criteri|\bspec(?:ification)?\b(?!\.\w)/i.test(text)) return "spec";
  return code === "review-blocked" ? "skill" : BY_CATEGORY[category];
}

/** Which part of the machinery a code is about. The others say that the work was checked, unless the text is about the computer. */
const LAYER_OF_CODE: Partial<Record<string, FailureLayer>> = {
  ...Object.fromEntries(["environment", "vendor-limit", "budget", "busy", "agent-timeout", "agent-failed", "sdd-crashed"].map((code) => [code, "harness"])),
  ...Object.fromEntries(["repair-gave-up", "stalled", "no-change", "review-blocked"].map((code) => [code, "loop"])),
  ...Object.fromEntries(["input-drift", "plan", "tasks-collided", "oss-unapproved", "settings", "oversize", "out-of-scope", "BASE_REFRESH_LIMIT", "MERGE_CONFLICT", "DELTA_VIOLATION"].map((code) => [code, "graph"])),
  ...Object.fromEntries(["merge-refused", "local-changes", "decision-restored", "run-interrupted", "unknown-effect"].map((code) => [code, "state"])),
};
/** As the coordinator says it of an artifact or a checkpoint that is not what was saved. */
const IS_LOST_STATE = /\b(?:artifact|checkpoint)s?\b[^\n]{0,200}\b(?:not what|cannot be used|made again|missing|gone|stale)\b/i;

function failureLayerOf(input: RootCauseInput, { category }: Diagnosis): FailureLayer {
  const code = input.problemCode ?? "";
  const known = LAYER_OF_CODE[code];
  if (known) return known;
  const text = [input.summary, input.detail].filter(Boolean).join("\n").slice(0, MAX_TEXT_CHARS);
  if (IS_OVERSIZE.test(text)) return "graph";
  // The report of a check is an artifact too, so only where the coordinator itself speaks
  if (isDeliveryCode(code) || (code === "check-failed" && IS_LOST_STATE.test(text))) return "state";
  return category === "environment" ? "harness" : "verification";
}

/** The same cause gives the same fingerprint, in every run and on every computer. No secret is part of it. */
export function fingerprintRootCause(input: RootCauseInput): RootCauseFingerprint {
  const found = diagnose(input);
  const normalizedSignature = normalize(found.signature);
  return {
    fingerprint: sha256Text(`${found.category}|${normalizedSignature}`).slice(0, 16),
    category: found.category,
    normalizedSignature,
    confidence: found.exact && normalizedSignature ? "exact" : "suspected_related",
    preventableAt: preventableAtOf(input, found),
    failureLayer: failureLayerOf(input, found),
  };
}

const textIn = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

export const rootCauseOfProof = ({ summary, details }: Pick<OutcomeProofRecord, "summary" | "details">): RootCauseFingerprint =>
  fingerprintRootCause({ summary, stderr: textIn(details.stderrTail), stdout: textIn(details.stdoutTail), exitCode: typeof details.exitCode === "number" ? details.exitCode : null });

/** What reviewers found, with how it could have been prevented. Attribution that is there already stays. */
export const withRootCauses = <T extends SettledFindingInput>(findings: T[]): T[] =>
  findings.map((finding) => {
    const { fingerprint, category, preventableAt } = fingerprintRootCause({ summary: finding.summary, problemCode: "review-blocked" });
    return { ...finding, rootCauseFingerprint: finding.rootCauseFingerprint ?? fingerprint, rootCauseCategory: finding.rootCauseCategory ?? category, preventableAt: finding.preventableAt ?? preventableAt };
  });

/** One friction event for each different cause among the outcomes that failed on a commit. */
export function recordOutcomeFriction(
  store: GoalStore,
  run: Pick<GoalRunRecord, "goalId" | "runId" | "planRevision" | "deliveryMode">,
  eventKind: "outcome_failure" | "post_merge_failure",
  proofs: OutcomeProofRecord[],
  { groupId, subjectSha }: { groupId?: string; subjectSha: string },
): void {
  const failed = proofs.filter((p) => p.verdict !== "PASS").map((p) => ({ verdict: p.verdict as "FAIL" | "INCONCLUSIVE", cause: rootCauseOfProof(p) }));
  for (const { verdict, cause } of new Map(failed.map((f) => [f.cause.fingerprint, f])).values()) {
    const metadata: GoalFrictionMetadata = {
      reason: "outcomes", verdict, planRevision: run.planRevision, deliveryMode: run.deliveryMode ?? "local_handoff",
      outcomeCount: failed.filter((f) => f.cause.fingerprint === cause.fingerprint).length, subjectSha,
    };
    store.recordFrictionEvent({
      goalId: run.goalId, runId: run.runId, groupId, eventKind, problemCode: verdict === "FAIL" ? "outcome-failed" : "outcome-inconclusive",
      rootCauseFingerprint: cause.fingerprint, rootCauseCategory: cause.category, preventableAt: cause.preventableAt, metadata,
    });
  }
}

// --- Which failures belong together -----------------------------------------------------------------------------------

export interface RootCauseItem {
  /** What failed, for a person: `outcome OUT-A`. */
  source: string;
  summary: string;
  rootCause: RootCauseFingerprint;
  /** Ids of the outcomes and groups that it is about. */
  subjects?: string[];
}

/**
 * Failures with the same diagnostic are one cluster. What nobody can be sure about never gets into such a cluster: it stays
 * one of its own, marked as suspected, that only names the clusters with the same category or about the same thing.
 */
export function clusterRootCauses(items: RootCauseItem[]): RootCauseCluster[] {
  const clusters = new Map<string, RootCauseCluster & { subjects: Set<string> }>();
  for (const { source, summary, rootCause, subjects = [] } of items) {
    const { fingerprint, category, preventableAt, failureLayer, confidence, normalizedSignature } = rootCause;
    const isExact = confidence === "exact";
    // Two failures that say nothing have nothing in common
    const id = isExact ? fingerprint : `suspected-${fingerprint}${normalizedSignature ? "" : `-${clusters.size + 1}`}`;
    const known = clusters.get(id);
    const cluster = known ?? { id, fingerprint, category, preventableAt, failureLayer, confidence, count: 0, sources: [], sampleSummary: summary, relatedClusterIds: [], subjects: new Set<string>() };
    cluster.count++;
    if (!cluster.sources.includes(source)) cluster.sources.push(source);
    for (const subject of subjects) cluster.subjects.add(subject);
    clusters.set(id, cluster);
  }
  const all = [...clusters.values()];
  const areRelated = (a: (typeof all)[number], b: (typeof all)[number]): boolean =>
    (a.confidence !== "exact" || b.confidence !== "exact") && (a.category === b.category || [...a.subjects].some((subject) => b.subjects.has(subject)));
  return all
    .map(({ subjects: _subjects, ...cluster }, i) => ({ ...cluster, relatedClusterIds: all.filter((other, j) => i !== j && areRelated(all[i], other)).map((other) => other.id) }))
    .sort((a, b) => Number(b.confidence === "exact") - Number(a.confidence === "exact") || b.count - a.count);
}

// --- The dossier ------------------------------------------------------------------------------------------------------

const HALTED: ReadonlySet<GoalStatus> = new Set(["WAITING_FOR_HUMAN", "INCONCLUSIVE", "FAILED", "ENVIRONMENT_FAILURE", "BUDGET_EXCEEDED", "PAUSED_VENDOR_LIMIT"]);
export const isHaltedGoal = (status: GoalStatus): boolean => HALTED.has(status);

const SHOWN_DECISIONS = 5;
const SHOWN_NOTES = 10;
const SHOWN_TOOL_RUNS = 5;
const MAX_DETAIL_CHARS = 1_200;
/** They turn the direction of text around, so a command could look like another one. */
const DIRECTION_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const clean = (text: string, maxLen?: number): string => redactSensitiveText(text.replace(DIRECTION_RE, ""), maxLen);
const cleanOrNull = (text: string | null | undefined, maxLen?: number): string | null => (text ? clean(text, maxLen) : null);
const inShell = (word: string): string => (/^[\w.:@%+=/-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

/** The groups as the plan in force has them, without the repairs of their outcomes. */
export const currentGroups = ({ run, groups }: GoalStoreSnapshot): GoalGroupRecord[] => groups.filter((g) => g.planRevision === run?.planRevision);
export const isRepairRow = (g: GoalGroupRecord): boolean => /^__repair_.*__$/.test(g.groupId);
const problemOf = (g: GoalGroupRecord): boolean => Boolean(g.deliveryProblemCode || g.deliveryProblemDetail) && g.deliveryPhase !== "merged";
const isAboutSignoff = (run: GoalRunRecord): boolean => run.problemCode === "other" && /\bsign-off\b/i.test(run.problemDetail ?? "");

export interface CurrentProof {
  proof: OutcomeProofRecord;
  earlier: OutcomeProofRecord[];
  /** Whether it is about the files that are delivered. False: they have changed since, or there is no finished candidate. */
  isCurrent: boolean;
}

/** What every outcome says now, and what the same check said before. A proof of the files that are delivered comes before a newer one of others. */
export function currentProofs({ run, proofs, groups }: GoalStoreSnapshot): CurrentProof[] {
  const trees = new Set([run?.postMergeTreeSha ?? run?.candidateTreeSha, ...(run?.postMergeTreeSha ? [] : groups.filter((g) => g.planRevision === run?.planRevision).map((g) => g.candidateTreeSha))]);
  const ofPlan = proofs.filter((p) => p.verificationPlanSha === run?.verificationPlanSha).sort((a, b) => a.verifiedAt.localeCompare(b.verifiedAt));
  return [...new Set(ofPlan.map((p) => p.outcomeId))].sort().map((outcomeId) => {
    const all = ofPlan.filter((p) => p.outcomeId === outcomeId);
    const proof = all.findLast((p) => trees.has(p.treeSha)) ?? all.at(-1)!;
    return { proof, earlier: all.filter((p) => p !== proof && p.verdict !== "PASS"), isCurrent: trees.has(proof.treeSha) };
  });
}

/** The outcomes that the run has to prove, and how: as they were approved, or else as the goal's files have them. Empty when neither says it. */
export function plannedOutcomes({ run, planApprovals }: GoalStoreSnapshot, rootDir: string): Array<{ id: string; kind: VerificationKind | null }> {
  const sha = run?.verificationPlanSha;
  if (!run || !sha) return [];
  try {
    const approved = planApprovals.findLast((a) => a.verificationPlanSha === sha && a.verificationPlanJson)?.verificationPlanJson;
    const files = approved ? null : loadGoalBundle(rootDir, run.goalId);
    const plan = approved ? (JSON.parse(approved) as { bindings: Array<{ outcome_id: string; verification_kind: VerificationKind }> }) : files?.verificationPlanSha === sha ? files.verificationPlan : null;
    return (plan?.bindings ?? []).map((b) => ({ id: String(b.outcome_id), kind: b.verification_kind }));
  } catch {
    return []; // What was checked is left to go by
  }
}

/** `policy.approval_ttl_hours` of goal.yaml. Undefined: there is none, or nobody can read the file now. */
export function approvalTtlOfGoal(rootDir: string, goalId: string): number | undefined {
  try {
    return loadGoalSpecOnly(rootDir, goalId).spec.policy?.approval_ttl_hours;
  } catch {
    return undefined;
  }
}

/** What is proven, what is not, and what nobody has looked at: that is neither passed nor failed. */
function describeOutcomes(snapshot: GoalStoreSnapshot, rootDir: string): Pick<EscalationDossier, "passedOutcomes" | "remainingOutcomes" | "unverifiedGaps"> {
  const planned = new Map(plannedOutcomes(snapshot, rootDir).map(({ id, kind }) => [id, kind]));
  const proofs = new Map(currentProofs(snapshot).map((p) => [p.proof.outcomeId, p]));
  const ids = [...new Set([...planned.keys(), ...proofs.keys()])].sort();
  const isPassed = (id: string): boolean => proofs.get(id)?.isCurrent === true && proofs.get(id)?.proof.verdict === "PASS";
  const gapOf = (id: string): string[] => {
    const { proof, isCurrent } = proofs.get(id) ?? {};
    if (planned.get(id) === "human_signoff") return [`${id}: human_signoff, a person has to look at it`];
    if (!proof) return [`${id}: NOT_RUN`];
    if (!isCurrent) return [`${id}: NOT_RUN on the files as they are now (${proof.verdict} at ${proof.candidateSha.slice(0, 8)} before)`];
    return proof.verdict === "INCONCLUSIVE" ? [`${id}: INCONCLUSIVE`] : [];
  };
  const remaining = ids.filter((id) => !isPassed(id));
  return { passedOutcomes: ids.filter(isPassed).map((id) => clean(id)), remainingOutcomes: remaining.map((id) => clean(id)), unverifiedGaps: remaining.flatMap(gapOf).map((gap) => clean(gap)) };
}

function failuresOf(snapshot: GoalStoreSnapshot): RootCauseItem[] {
  const { run, provisionalFindings } = snapshot;
  if (!run) return [];
  const groups = currentGroups(snapshot);
  const proofs = currentProofs(snapshot);
  const ids = [...new Set([...proofs.map(({ proof }) => proof.outcomeId), ...groups.map((g) => g.groupId)])];
  /** The groups that are only named with a quote, because an id can be an ordinary word. */
  const subjectsIn = (text: string): string[] => ids.filter((id) => text.includes(`'${id}'`) || (/[A-Z]/.test(id) && new RegExp(`(?<![\\w-])${id.replace(/[^\w-]/g, "\\$&")}(?![\\w-])`).test(text)));

  const items: RootCauseItem[] = [];
  for (const { proof, earlier } of proofs) {
    if (proof.verdict === "PASS") continue;
    const rootCause = rootCauseOfProof(proof);
    // Only the same failure again. Another one was put right meanwhile
    const again = earlier.filter((p) => rootCauseOfProof(p).fingerprint === rootCause.fingerprint);
    for (const p of [proof, ...again]) {
      items.push({ source: `outcome ${p.outcomeId} at ${p.candidateSha.slice(0, 8)}`, summary: `${p.outcomeId} ${p.verdict}: ${p.summary}`, rootCause, subjects: [p.outcomeId] });
    }
  }
  for (const g of groups.filter(problemOf)) {
    const detail = g.deliveryProblemDetail ?? g.deliveryProblemCode!;
    items.push({ source: `group ${g.groupId}`, summary: detail, rootCause: fingerprintRootCause({ summary: detail, problemCode: g.deliveryProblemCode }), subjects: [g.groupId, ...subjectsIn(detail)] });
  }
  const unfinished = new Set(groups.filter((g) => g.status !== "completed").map((g) => g.groupId));
  for (const f of provisionalFindings.filter((p) => p.planRevision === run.planRevision && unfinished.has(p.groupId))) {
    items.push({
      source: `review of group ${f.groupId}`, summary: f.filePath ? `[${f.filePath}] ${f.summary}` : f.summary,
      rootCause: fingerprintRootCause({ summary: f.summary, problemCode: "review-blocked" }), subjects: [f.groupId],
    });
  }
  if (run.problemCode && isHaltedGoal(run.status) && !isAboutSignoff(run)) {
    const detail = run.problemDetail ?? run.problemCode;
    items.push({ source: `run ${run.runId}`, summary: detail, rootCause: fingerprintRootCause({ summary: detail, problemCode: run.problemCode }), subjects: subjectsIn(detail) });
  }
  return items;
}

/** One thing that a person can do now. */
export interface NextStep {
  command: string;
  /** Left out: it is about the whole goal. */
  groupId?: string;
  /** Of an approval. */
  gate?: string;
  /** Of an approval of a candidate: the commit that it is about, for `--expect-sha`. */
  sha?: string;
  /** What a yes to an approval means. */
  question?: string;
}

const QUESTIONS: Record<string, string> = {
  gate_plan: "Build it by this plan?",
  gate_open_pr: "Open a pull request with this candidate?",
  gate_6_promote: "Hand this candidate over?",
  gate_group_oversize: "Let this group be larger than it was planned?",
};

export type ApprovalState = "none" | "current" | "expired";

/**
 * Whether somebody has approved that exactly this candidate leaves, and whether that still counts. With `g` it is about the
 * pull request of that group. As `hasCurrentApproval` of the store has it, and the bindings of the coordinator and of Mode A,
 * as far as that can be told without git: not which branch a pull request goes to, nor what its data says.
 */
export function handoffApprovalState({ run, approvals }: GoalStoreSnapshot, g: GoalGroupRecord | null, now: Date, maxTtlHours?: number): ApprovalState {
  if (!run) return "none";
  const wanted: Partial<Record<keyof GoalApprovalRecord, unknown>> = {
    goalId: run.goalId, runId: run.runId, gateId: g || run.deliveryMode === "mode_b_pr" ? "gate_open_pr" : "gate_6_promote", groupId: g?.groupId, candidateSha: g ? g.candidateSha : run.candidateSha, planRevision: run.planRevision, specSha: run.specSha,
    verificationPlanSha: run.verificationPlanSha, executionPlanSha: run.executionPlanSha, verifiedBaseSha: g ? g.verifiedBaseSha : (run.verifiedBaseSha ?? run.baseSha),
  };
  const binding: Record<string, unknown> = {
    ...(g ? { groupId: g.groupId, groupHash: g.groupHash, candidateSha: g.candidateSha, verifiedBaseSha: g.verifiedBaseSha, deliveryBranchName: g.deliveryBranchName, deliveryAttempt: g.deliveryAttempt ?? 0 } : {}),
    ...(run.prProvider ? { provider: run.prProvider } : {}), ...(run.prRepo ? { repository: run.prRepo } : {}), ...(run.prRemote ? { remote: run.prRemote } : {}),
  };
  const isBound = (json: string | null | undefined): boolean => {
    if (!json) return true; // It does not say. The run asks again when that is not enough
    try {
      const said = JSON.parse(json) as Record<string, unknown>;
      return Object.entries(binding).every(([field, value]) => value === undefined || value === null || said[field] === undefined || said[field] === value);
    } catch {
      return false;
    }
  };
  const approval = approvals.findLast((a) => Object.entries(wanted).every(([field, value]) => ((a as unknown as Record<string, unknown>)[field] ?? null) === (value ?? null)) && isBound(a.bindingJson));
  if (!approval || !isValidHumanActor(approval.actor)) return "none";
  return hasExpired(approval, now, maxTtlHours) ? "expired" : "current";
}

const nextCommandsOf = (snapshot: GoalStoreSnapshot, now: Date, maxTtlHours?: number): string[] => [...new Set(nextStepsOf(snapshot, now, maxTtlHours).map((step) => step.command))];

/** What a person can do now, the most likely first. Never one that would be refused as far as the database says. */
export function nextStepsOf(snapshot: GoalStoreSnapshot, now: Date, maxTtlHours?: number): NextStep[] {
  const { run } = snapshot;
  if (!run) return [];
  const id = inShell(run.goalId);
  const groups = currentGroups(snapshot).filter((g) => !isRepairRow(g));
  const resumeCommand = `sdd goal resume ${id}`;
  const resume: NextStep = { command: resumeCommand };
  const about = (groupId?: string) => (groupId ? { groupId } : {});
  const approve = (gate: string, groupId?: string): NextStep => {
    const group = groupId ? currentGroups(snapshot).find((g) => g.groupId === groupId) : undefined;
    const sha = gate === "gate_plan" ? null : gate === "gate_group_oversize" ? group?.headSha : groupId ? group?.candidateSha : isMerged ? run.mergedSha : run.candidateSha;
    return {
      command: `sdd goal approve --id ${id} --gate ${inShell(gate)}${groupId ? ` --group ${inShell(groupId)}` : ""} --actor <name>`, ...about(groupId), gate, ...(sha ? { sha } : {}),
      question: gate.startsWith("outcome:") ? "Does this outcome look right?" : (QUESTIONS[gate] ?? "Approve it?"),
    };
  };
  const steer = (groupId?: string): NextStep => ({ command: `sdd goal steer ${id} --note "<guidance>"${groupId ? ` --group ${inShell(groupId)}` : ""}`, ...about(groupId) });
  const isMerged = run.deliveryPhase === "post_merge_verifying" || run.deliveryPhase === "delivered";
  if (run.status === "PLAN_GATE") return [approve("gate_plan"), resume];
  if (run.status === "PAUSED") return [resume]; // The operator stopped it. Why is in `problemDetail`
  if (run.status === "VERIFIED") return [approve(run.deliveryMode === "mode_b_pr" ? "gate_open_pr" : "gate_6_promote"), resume];
  if (!isHaltedGoal(run.status)) return [];
  if (run.status === "BUDGET_EXCEEDED") return [{ command: `${resumeCommand} --max-cost <usd>` }];
  if (run.status === "PAUSED_VENDOR_LIMIT" || run.status === "ENVIRONMENT_FAILURE") return [resume];

  const steps: NextStep[] = [];
  const detail = run.problemDetail ?? "";
  if (run.deliveryMode === "mode_a_prs") {
    for (const g of groups) {
      if (g.deliveryPhase === "merged") continue;
      if (g.deliveryProblemCode && ["PR_CLOSED", "PR_MISSING", "PR_AMBIGUOUS", "PR_HEAD_DIVERGED", "PR_TARGET_MISMATCH", "MERGED_INTO_WRONG_TARGET"].includes(g.deliveryProblemCode)) {
        steps.push({ command: `sdd goal reopen ${id} --group ${inShell(g.groupId)}`, groupId: g.groupId });
      } else if (!g.deliveryProblemCode && (g.deliveryPhase === "verified_ready" || g.deliveryPhase === "publishing" || g.deliveryPhase === "retarget_pending")) {
        if (g.deliveryPhase === "retarget_pending" || handoffApprovalState(snapshot, g, now, maxTtlHours) !== "current") steps.push(approve("gate_open_pr", g.groupId));
      } else if (g.deliveryProblemCode?.startsWith("OUTCOME_") && !isMerged) steps.push(steer(g.groupId));
    }
    // As the goal asks for it, with the id of the outcome
    for (const [, gate, groupId] of detail.matchAll(/--gate (outcome:\S+)(?: --group (\S+))? --actor/g)) steps.push(approve(gate, groupId));
  } else {
    if (isAboutSignoff(run)) {
      const [, outcomes = ""] = /outcome\(s\): (.+?)\.?$/.exec(detail) ?? /\bfor: (.+?)\.?$/.exec(detail) ?? [];
      steps.push(...outcomes.split(", ").filter(Boolean).map((outcome) => approve(`outcome:${outcome}`)));
    }
    if (run.deliveryPhase === "pr_open" && run.problemCode) steps.push({ command: `sdd goal reopen ${id}` });
  }
  if (IS_OVERSIZE.test(detail)) {
    // Also a repair, which is approved like a group
    const paused = currentGroups(snapshot).filter((g) => g.status === "executing" && g.headSha && g.engine === "direct-fix");
    const named = paused.filter((g) => detail.includes(`'${g.groupId}'`));
    steps.push(...(named.length > 0 ? named : paused).map((g) => approve("gate_group_oversize", g.groupId)));
  } else if (/--max-base-refreshes\b/.test(detail)) steps.push({ command: `${resumeCommand} --max-base-refreshes <n>` });
  else if (steps.length === 0 && run.problemCode && !isMerged && run.deliveryPhase !== "pr_open") steps.push(steer());
  return [...steps, resume];
}

function describeGroup(g: GoalGroupRecord): EscalationDossierGroup {
  let artifactSha256: string | null = null;
  try {
    artifactSha256 = artifactDigestsOf(g)?.[SELF_ARTIFACT_KEY] ?? null;
  } catch {
    // Unreadable. The run itself says so when it needs them
  }
  return {
    groupId: clean(g.groupId), engine: g.engine, status: g.status, deliveryPhase: g.deliveryPhase ?? "none", candidateSha: g.candidateSha ?? g.integratedSha ?? g.headSha,
    branchName: cleanOrNull(g.deliveryBranchName ?? g.branchName), prId: cleanOrNull(g.prId), prUrl: cleanOrNull(g.prUrl), artifactSha256, repairsUsed: g.repairsUsed,
    problemCode: cleanOrNull(g.deliveryProblemCode), problemDetail: cleanOrNull(g.deliveryProblemDetail, MAX_DETAIL_CHARS),
  };
}

/** The tests and checks of this run. One that nobody marked with a goal counts when it ran in this project while the goal did. */
function toolRunsOf(rootDir: string, run: GoalRunRecord): EscalationDossier["toolRuns"] {
  const project = repoRelativeDir(rootDir);
  const runs = readRecentToolRunsReadonly(rootDir, { limit: 200 }).filter(
    (r) => isRunOfProject(r.cwd, project) && r.startedAt >= run.createdAt && (r.goalId ? r.goalId === run.goalId : r.startedAt <= run.updatedAt),
  );
  const isGood = (r: (typeof runs)[number]) => r.status === "pass" || r.status === "running";
  return [...runs.filter((r) => !isGood(r)), ...runs.filter(isGood)].slice(0, SHOWN_TOOL_RUNS).map((r) => ({
    receiptId: r.receiptId, kind: clean(r.kind), command: clean(r.command), status: r.status, exitCode: r.exitCode, durationMs: r.durationMs, summary: clean(r.summary), summaryMissing: r.summaryMissing, logPath: cleanOrNull(r.logPath), startedAt: r.startedAt,
  }));
}

/**
 * Why a goal stopped and what to do about it, from its database, and from its files only which outcomes it has. Reads and nothing else: no lock, no upgrade, no
 * folder, so it also works while the goal runs and in a checkout that nobody may write to.
 */
export function buildEscalationDossier({ rootDir, projectId, goalId, snapshot = readGoalStoreSnapshot(rootDir, projectId, goalId), now = new Date() }: { rootDir: string; projectId: string; goalId: string; snapshot?: GoalStoreRead; now?: Date }): EscalationDossier {
  const nothing = { goalId: clean(goalId), error: null, schemaVersion: null, run: null, rootCauses: [], passedOutcomes: [], remainingOutcomes: [], unverifiedGaps: [], priorAttempts: 0, groups: [], observerDecisions: [], steeringNotes: [], toolRuns: [], nextCommands: [] };
  if (!snapshot.ok) {
    return snapshot.reason === "not_found" ? { ...nothing, state: "not_started" } : { ...nothing, state: "unreadable", error: clean(snapshot.error ?? "unknown error") };
  }
  const { run, schemaVersion } = snapshot;
  if (!run) return { ...nothing, state: "not_started", schemaVersion };

  // Every call that was written down, also when the run was killed before it had added them up
  const committedUsd = snapshot.effects.reduce((sum, e) => sum + (e.status === "pending" ? e.reservedUsd : e.settledUsd), 0);
  return {
    ...nothing,
    state: "ok",
    schemaVersion,
    run: {
      runId: clean(run.runId), status: run.status, halted: isHaltedGoal(run.status), planRevision: run.planRevision, deliveryMode: run.deliveryMode ?? "local_handoff", deliveryPhase: run.deliveryPhase ?? "none",
      spentUsd: snapshot.effects.length > 0 ? Math.round(committedUsd * 10_000) / 10_000 : run.spentUsd, limitUsd: run.limitUsd, repairsUsed: run.repairsUsed, candidateSha: run.candidateSha ?? run.mergedSha ?? null, prUrl: cleanOrNull(run.prUrl),
      problemCode: run.problemCode, problemDetail: cleanOrNull(run.problemDetail, MAX_DETAIL_CHARS), updatedAt: run.updatedAt,
    },
    rootCauses: clusterRootCauses(failuresOf(snapshot)).map((c) => ({ ...c, sources: c.sources.map((source) => clean(source)), sampleSummary: clean(c.sampleSummary) })),
    ...describeOutcomes(snapshot, rootDir),
    priorAttempts: run.repairsUsed + currentGroups(snapshot).reduce((sum, g) => sum + g.repairsUsed, 0),
    groups: currentGroups(snapshot).map(describeGroup),
    observerDecisions: snapshot.observerEvents.slice(-SHOWN_DECISIONS).map((e) => {
      const { hint, lenses } = decodeObserverHint(e.hint);
      return {
        groupId: clean(e.groupId), action: e.action, reason: clean(e.reason),
        // A damaged envelope comes back as it is, and that is nothing to read
        hint: hint?.startsWith("SDD_OBSERVER_HINT_") ? null : cleanOrNull(hint),
        lenses: lenses.map((lens) => clean(lens)), suggestedPlanAdjustment: cleanOrNull(e.suggestedPlanAdjustment), createdAt: e.createdAt,
      };
    }),
    steeringNotes: snapshot.steeringNotes.slice(-SHOWN_NOTES).map((n) => ({
      id: n.id, groupId: cleanOrNull(n.groupId), actor: clean(n.actor), note: clean(n.note), consumedByGroup: cleanOrNull(n.consumedByGroup), createdAt: n.createdAt,
    })),
    toolRuns: toolRunsOf(rootDir, run),
    nextCommands: nextCommandsOf(snapshot, now, approvalTtlOfGoal(rootDir, run.goalId)).map((command) => clean(command)),
  };
}

const describeCause = (c: RootCauseCluster): string =>
  `[${c.category}] ${c.count}x, ${c.confidence === "exact" ? "certain" : "suspected"}, preventable at: ${c.preventableAt}, layer: ${c.failureLayer} — ${c.sampleSummary}`;

/** For `sdd goal dossier`. */
export function renderEscalationDossier(dossier: EscalationDossier): string {
  const { goalId, run } = dossier;
  if (dossier.state === "unreadable") return `Goal '${goalId}': its database cannot be read: ${dossier.error}`;
  if (!run) return `Goal '${goalId}': not started yet.`;
  const section = (title: string, lines: string[]): string[] => (lines.length > 0 ? ["", title, ...lines.map((line) => `  ${line}`)] : []);
  const groupLine = (g: EscalationDossierGroup): string[] => [
    `${g.groupId} [${g.engine}]: ${g.status}${g.deliveryPhase !== "none" ? `, delivery ${g.deliveryPhase}` : ""}${g.candidateSha ? ` @ ${g.candidateSha.slice(0, 8)}` : ""}${g.branchName ? ` on ${g.branchName}` : ""}${g.prId ? `, PR #${g.prId}${g.prUrl ? ` ${g.prUrl}` : ""}` : ""}${g.artifactSha256 ? `, artifact ${g.artifactSha256.slice(0, 8)}` : ""}${g.repairsUsed > 0 ? `, repairs: ${g.repairsUsed}` : ""}`,
    ...(g.problemCode || g.problemDetail ? [`  ${[g.problemCode, g.problemDetail].filter(Boolean).join(": ")}`] : []),
  ];
  return [
    `Escalation dossier of goal '${goalId}' [${run.status}]`,
    `  run ${run.runId}, plan revision ${run.planRevision}, ${run.deliveryMode}${run.deliveryPhase !== "none" ? ` (${run.deliveryPhase})` : ""}${run.candidateSha ? `, candidate ${run.candidateSha.slice(0, 12)}` : ""}`,
    `  spend: $${run.spentUsd.toFixed(2)}${run.limitUsd !== null ? ` / $${run.limitUsd.toFixed(2)}` : ""} | repairs: ${run.repairsUsed}`,
    ...(run.prUrl ? [`  pr: ${run.prUrl}`] : []),
    ...(run.problemCode || run.problemDetail ? [`  why: ${[run.problemCode, run.problemDetail].filter(Boolean).join(": ")}`] : []),
    ...section("Root causes", dossier.rootCauses.flatMap((c, i) => [
      `${i + 1}. ${describeCause(c)}`,
      `   in: ${c.sources.join(", ")}${c.relatedClusterIds.length > 0 ? ` | may be related to: ${c.relatedClusterIds.map((id) => `#${dossier.rootCauses.findIndex((other) => other.id === id) + 1}`).join(", ")}` : ""} | ${c.fingerprint}`,
    ])),
    ...section("Outcomes", [
      ...(dossier.passedOutcomes.length > 0 ? [`passed: ${dossier.passedOutcomes.join(", ")}`] : []),
      ...(dossier.remainingOutcomes.length > 0 ? [`remaining: ${dossier.remainingOutcomes.join(", ")}`] : []),
      ...(dossier.unverifiedGaps.length > 0 ? ["not verified, so neither passed nor failed:", ...dossier.unverifiedGaps.map((gap) => `  ${gap}`)] : []),
      `prior attempts: ${dossier.priorAttempts} repair(s)`,
    ]),
    ...section("Groups", dossier.groups.flatMap(groupLine)),
    ...section("Observer", dossier.observerDecisions.map((d) => `${d.groupId}: ${d.action} — ${d.reason}${d.hint ? ` Hint: ${d.hint}` : ""}${d.lenses.length > 0 ? ` Lenses: ${d.lenses.join(", ")}` : ""}${d.suggestedPlanAdjustment ? ` Suggested change of the plan (not made): ${d.suggestedPlanAdjustment}` : ""}`)),
    ...section("Notes", dossier.steeringNotes.map((n) => `#${n.id} for ${n.groupId ? `group ${n.groupId}` : "the whole goal"} by ${n.actor}, ${n.consumedByGroup ? `given to ${n.consumedByGroup}` : "not given to an agent yet"}: ${n.note}`)),
    ...section("Tests and checks", dossier.toolRuns.map((r) => `${r.status} ${r.kind}: ${r.command}${r.summary ? ` — ${r.summary}` : ""} | log: ${r.logPath ?? "none"}`)),
    ...section("Next", dossier.nextCommands),
  ].join("\n");
}

const SHOWN_CAUSES = 3;
/** The same in a few lines, for `sdd goal status` of a halted goal. Nothing for any other. */
export function summarizeEscalation(dossier: EscalationDossier): string[] {
  if (!dossier.run?.halted) return [];
  const { rootCauses, nextCommands, goalId } = dossier;
  const hidden = rootCauses.length - SHOWN_CAUSES;
  return [
    "  Escalation Dossier",
    ...(rootCauses.length === 0 ? ["    nothing failed: it waits for a decision"] : []),
    ...rootCauses.slice(0, SHOWN_CAUSES).map((c, i) => `    ${i + 1}. ${describeCause({ ...c, sampleSummary: c.sampleSummary.length > 160 ? `${c.sampleSummary.slice(0, 159)}…` : c.sampleSummary })}`),
    ...(hidden > 0 ? [`    and ${hidden} more`] : []),
    ...dossier.toolRuns.filter((r) => r.status === "timeout" || r.status === "crashed" || r.summaryMissing).slice(0, 1).map((r) => `    ${r.status}: ${r.command} | log: ${r.logPath ?? "none"}`),
    ...nextCommands.map((command) => `    next: ${command}`),
    `    more: sdd goal dossier ${goalId}`,
  ];
}
