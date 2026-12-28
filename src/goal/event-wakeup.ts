import crypto from "node:crypto";
import path from "node:path";
import { loadProject } from "../loader.ts";
import { type GoalCoordinatorResult, runGoal, type RunGoalOptions } from "./coordinator.ts";
import { readProjectGoals } from "./scorecard.ts";
import { resolveContainedPolicy } from "../sandbox/contained.ts";
import { resolveUnattendedPolicy, UnattendedLedger, type UnattendedOptions } from "./unattended-limits.ts";
import { awaitedPullRequest, canonicalWebRepository, type GoalWakeupExpectation, type PullRequestRef, WATCH_HOSTS, type WatchHost } from "./wakeup-match.ts";

/**
 * Wakes a goal when its pull request is merged or closed, instead of asking the provider again and again. An event is only a
 * hint: it can name no goal and start none, and what it says about the pull request is never believed. The goal that waits
 * for exactly this pull request is resumed, asks the provider itself, and has the limits of goals that nobody watches.
 */

export type WakeupProvider = PullRequestRef["provider"];
export const MAX_WAKEUP_BODY_BYTES = 262_144;
export const MAX_PENDING_WAKEUPS = 32;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** An event that is refused, with the HTTP status that says why. */
export class WakeupRefused extends Error {
  constructor(
    readonly status: 400 | 401 | 413,
    message: string,
  ) {
    super(message);
    this.name = "WakeupRefused";
  }
}

/** All bytes of a stream, or null as soon as there are more than an event may have. The rest is not read. */
export async function readBounded(stream: ReadableStream<Uint8Array> | null, maxBytes = MAX_WAKEUP_BODY_BYTES): Promise<Uint8Array | null> {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, size);
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

// --- Who sent it ----------------------------------------------------------------------------------------------------------

/** `X-Hub-Signature-256` of exactly these bytes. Without a secret nothing is valid. */
export function verifyGithubSignature(rawBody: Uint8Array, signature: string | null | undefined, secret: string): boolean {
  const [, hex] = /^sha256=([0-9a-f]{64})$/i.exec(signature ?? "") ?? [];
  if (!secret.trim() || !hex) return false;
  return crypto.timingSafeEqual(Buffer.from(hex, "hex"), crypto.createHmac("sha256", secret).update(rawBody).digest());
}

/** `X-Gitlab-Token`. Compared as digests, which have the same length whatever was sent. */
export function verifyGitlabToken(token: string | null | undefined, secret: string): boolean {
  if (!secret.trim() || !token) return false;
  const digest = (text: string) => crypto.createHash("sha256").update(text).digest();
  return crypto.timingSafeEqual(digest(token), digest(secret));
}

// --- What it says ---------------------------------------------------------------------------------------------------------

export interface WakeupEvent extends PullRequestRef {
  /** What the event says. Only the provider itself is believed. */
  state: "merged" | "closed";
  /** The same when the provider sends the event again. */
  deliveryId: string;
}
export type ParsedWakeup = { kind: "ignored"; reason: string } | { kind: "pull_request"; event: WakeupEvent };

const DELIVERY_ID_RE = /^[\w.:-]{1,200}$/;
type Json = Record<string, unknown>;
const objectIn = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});

function parseBody(rawBody: Uint8Array): Json {
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    throw new WakeupRefused(400, "The event is no JSON. Choose the content type application/json for the webhook.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new WakeupRefused(400, "The event is no JSON object.");
  return payload as Json;
}

function pullRequestOf(provider: WakeupProvider, address: unknown, number: unknown): PullRequestRef {
  if (!Number.isSafeInteger(number) || Number(number) < 1) throw new WakeupRefused(400, "The event does not name the number of its pull request.");
  try {
    return { provider, repository: canonicalWebRepository(address), prId: String(number) };
  } catch (err) {
    throw new WakeupRefused(400, messageOf(err));
  }
}

/** Which pull request was merged or closed. Every other event is `ignored`. `eventType` left out: the body says what it is (GitHub Actions keeps it in a file). */
export function parseWakeupEvent(rawBody: Uint8Array, { provider, eventType, deliveryId }: { provider: WakeupProvider; eventType?: string | null; deliveryId?: string | null }): ParsedWakeup {
  const ignored = (reason: string): ParsedWakeup => ({ kind: "ignored", reason });
  if (provider === "github" && eventType === "ping") return ignored("ping");
  if (provider === "github" && eventType && eventType !== "pull_request") return ignored("another event than pull_request");
  if (deliveryId && !DELIVERY_ID_RE.test(deliveryId)) throw new WakeupRefused(400, "The id of the delivery has characters that no provider uses.");
  const payload = parseBody(rawBody);
  // Without an id the same bytes are the same event
  const id = deliveryId || `sha256:${crypto.createHash("sha256").update(rawBody).digest("hex")}`;

  if (provider === "github") {
    const pr = objectIn(payload.pull_request);
    if (payload.action !== "closed" || payload.pull_request === undefined) return ignored("no pull request was merged or closed");
    return { kind: "pull_request", event: { ...pullRequestOf(provider, objectIn(payload.repository).html_url, pr.number), state: pr.merged === true ? "merged" : "closed", deliveryId: id } };
  }
  const { state, action, iid } = objectIn(payload.object_attributes);
  const isMerged = state === "merged" || action === "merge";
  if (payload.object_kind !== "merge_request" || !(isMerged || state === "closed" || action === "close")) return ignored("no merge request was merged or closed");
  return { kind: "pull_request", event: { ...pullRequestOf(provider, objectIn(payload.project).web_url, iid), state: isMerged ? "merged" : "closed", deliveryId: id } };
}

// --- Which goal waits for it ------------------------------------------------------------------------------------------------

export interface WakeupMatch {
  goalId: string;
  expected: GoalWakeupExpectation;
}

/** Reads the goals' databases as they are. `unreadable`: goals that may wait for it too, but nobody can tell. */
export function findWakeupMatches(rootDir: string, projectId: string, pr: PullRequestRef): { matches: WakeupMatch[]; unreadable: string[] } {
  const { provider, repository, prId, state } = pr;
  const matches: WakeupMatch[] = [];
  const unreadable: string[] = [];
  for (const { goalId, read } of readProjectGoals(rootDir, projectId)) {
    if (!read.ok) {
      if (read.reason === "unreadable") unreadable.push(goalId);
      continue;
    }
    const { run, groups } = read;
    const awaited = awaitedPullRequest(run, groups, pr);
    if (run && awaited) matches.push({ goalId, expected: { runId: run.runId, planRevision: run.planRevision, groupId: awaited.groupId, provider, repository, prId, ...(state ? { state } : {}) } });
  }
  return { matches, unreadable };
}

// --- One event --------------------------------------------------------------------------------------------------------------

type LimitOptions = Omit<UnattendedOptions, "unattended">;
/** How the agents of a goal that goes on are chosen, and what tests replace. Never what goal it is, or that it is unattended. */
export type WakeRunOptions = Omit<RunGoalOptions, "rootDir" | "goalId" | "expectedWakeup" | keyof UnattendedOptions>;

interface WakeContext extends LimitOptions {
  rootDir: string;
  runOptions?: WakeRunOptions;
  onEvent?: (msg: string) => void;
  /** Resumes a goal. `runGoal`, unless a test says otherwise. */
  resume?: (opts: RunGoalOptions) => Promise<GoalCoordinatorResult>;
}

/** Limits that cannot be read, and containers that contradict what this computer or the project requires, are an error. A goal may require more. */
function checkSettings(context: WakeContext): void {
  resolveUnattendedPolicy({ ...context, unattended: true });
  resolveContainedPolicy({ rootDir: path.resolve(context.rootDir), project: loadProject(path.resolve(context.rootDir)).config.factory?.sandbox, cli: context.runOptions });
}

export interface GoalWakeOptions extends WakeContext {
  /** As they came in: a signature is about the bytes. */
  rawBody: Uint8Array;
  /** Left out: what the credentials or the body look like. */
  provider?: WakeupProvider;
  eventType?: string | null;
  deliveryId?: string | null;
  signature?: string | null;
  token?: string | null;
  /** Left out: the caller knows where the event comes from. An empty one is never valid. */
  secret?: string;
  /** Says what would be woken, and writes nothing. */
  dryRun?: boolean;
}

/**
 * `completed`: the goal went on as far as it gets, or has no use for the event. `released`: it could not go on now, so the
 * same event may come again. `duplicate`: that was dealt with, or is being dealt with.
 */
export interface WokenGoal {
  goalId: string;
  groupId: string | null;
  outcome: "completed" | "stale" | "released" | "duplicate" | "would_wake";
  /** Of the goal afterwards. */
  status?: string;
  detail?: string;
}

export interface GoalWakeResult {
  /** `ignored`: no event that wakes anything. `no_match`: no goal waits for that pull request. `handled`: see `goals`. */
  status: "ignored" | "no_match" | "handled";
  reason?: string;
  event?: WakeupEvent;
  goals: WokenGoal[];
  unreadableGoals: string[];
}

interface Claim extends WakeupMatch {
  event: WakeupEvent;
  projectId: string;
  deliveryKey: string;
}

function withLedger<T>(work: (ledger: UnattendedLedger) => T, now?: () => Date): T {
  const ledger = new UnattendedLedger(now ? { now: () => now().getTime() } : {});
  try {
    return work(ledger);
  } finally {
    ledger.close();
  }
}

function assertAuthentic(provider: WakeupProvider, { rawBody, signature, token, secret }: Pick<GoalWakeOptions, "rawBody" | "signature" | "token" | "secret">): void {
  if (secret === undefined) return;
  const isValid = provider === "github" ? verifyGithubSignature(rawBody, signature, secret) : verifyGitlabToken(token, secret);
  if (!isValid) throw new WakeupRefused(401, "The event is not signed with the secret of this webhook.");
}

function providerOf({ provider, signature, token, rawBody }: GoalWakeOptions): WakeupProvider {
  return provider ?? (signature ? "github" : token ? "gitlab" : parseBody(rawBody).object_kind === undefined ? "github" : "gitlab");
}

/** Everything before a goal is woken. What is claimed has to be passed to `dispatchClaim` or `releaseClaims`. */
function acceptWakeup(opts: GoalWakeOptions): { result: GoalWakeResult; claims: Claim[] } {
  const { rawBody, eventType, deliveryId } = opts;
  if (rawBody.byteLength > MAX_WAKEUP_BODY_BYTES) throw new WakeupRefused(413, `The event is larger than ${MAX_WAKEUP_BODY_BYTES} bytes.`);
  const provider = providerOf(opts);
  assertAuthentic(provider, opts); // Before anything of the body counts
  const parsed = parseWakeupEvent(rawBody, { provider, eventType, deliveryId });
  if (parsed.kind === "ignored") return { result: { status: "ignored", reason: parsed.reason, goals: [], unreadableGoals: [] }, claims: [] };

  const { event } = parsed;
  const rootDir = path.resolve(opts.rootDir);
  const projectId = loadProject(rootDir).config.project.id;
  const { matches, unreadable } = findWakeupMatches(rootDir, projectId, event);
  const result: GoalWakeResult = { status: matches.length > 0 ? "handled" : "no_match", event, goals: [], unreadableGoals: unreadable };
  if (matches.length === 0) return { result: { ...result, reason: `No goal waits for PR #${event.prId} of ${event.repository}.` }, claims: [] };
  const goalOf = ({ goalId, expected: { groupId } }: WakeupMatch) => ({ goalId, groupId });
  if (opts.dryRun) return { result: { ...result, goals: matches.map((match) => ({ ...goalOf(match), outcome: "would_wake" })) }, claims: [] };

  const claims: Claim[] = [];
  // Key strictly on the authenticated raw payload digest (never the unsigned X-GitHub-Delivery header!)
  const deliveryKey = `${provider}:sha256:${crypto.createHash("sha256").update(rawBody).digest("hex")}`;
  withLedger((ledger) => {
    try {
      for (const match of matches) {
        const claim = ledger.claimDelivery({ deliveryKey, projectId, goalId: match.goalId, provider, repository: event.repository, prId: event.prId });
        if (claim === "claimed") claims.push({ ...match, event, projectId, deliveryKey });
        else result.goals.push({ ...goalOf(match), outcome: "duplicate" });
      }
    } catch (err) {
      for (const claim of claims) ledger.releaseDelivery(claim); // All goals of the event, or it can come again for all
      throw err;
    }
  }, opts.runOptions?.now);
  return { result, claims };
}

const releaseClaims = (claims: Claim[]): void => {
  if (claims.length > 0) withLedger((ledger) => claims.forEach((claim) => ledger.releaseDelivery(claim)));
};

/** Why the same event has to be able to come again: the goal did not get to use it. Null: it did. */
function whyAgain({ run, groups = [], unattendedRefusal, staleWakeup }: GoalCoordinatorResult, { event, expected }: Claim): string | null {
  if (staleWakeup) return null;
  if (unattendedRefusal) return unattendedRefusal.reason;
  // Something outside was missing, or the operator stopped it
  if (["ENVIRONMENT_FAILURE", "UNKNOWN_EFFECT", "PAUSED"].includes(run.status)) return run.problemDetail ?? run.status;
  if (event.state !== "merged" || !awaitedPullRequest(run, groups, event)) return null;
  const isSeenOpen =
    expected.groupId === null
      ? run.deliveryPhase === "pr_open" && run.status === "PR_OPEN"
      : run.deliveryPhase === "groups_active" && !groups.find((g) => g.groupId === expected.groupId && g.planRevision === run.planRevision)?.deliveryProblemCode;
  return isSeenOpen ? `The provider does not show yet that PR #${event.prId} is merged.` : null;
}

/** Resumes the goal that waits for the pull request, and settles the claim whatever comes of it. */
async function dispatchClaim(context: WakeContext, claim: Claim): Promise<WokenGoal> {
  const { rootDir, runOptions, maxRuns24h, maxCost24hUsd, onEvent, resume = runGoal } = context;
  const { goalId, expected, event } = claim;
  const woken = { goalId, groupId: expected.groupId };
  onEvent?.(`[WAKE] Goal '${goalId}' goes on: PR #${event.prId} of ${event.repository} is said to be ${event.state}.`);
  let ended: WokenGoal;
  try {
    const result = await resume({ onEvent, ...runOptions, rootDir, goalId, unattended: true, maxRuns24h, maxCost24hUsd, expectedWakeup: expected });
    const again = whyAgain(result, claim);
    const detail = again ?? result.staleWakeup ?? result.run.problemDetail ?? undefined;
    ended = { ...woken, outcome: again ? "released" : result.staleWakeup ? "stale" : "completed", status: result.run.status, detail };
  } catch (err) {
    ended = { ...woken, outcome: "released", detail: messageOf(err) }; // Another run has the goal, or its files have to be put right first
  }
  withLedger((ledger) => (ended.outcome === "released" ? ledger.releaseDelivery(claim) : ledger.completeDelivery(claim)), runOptions?.now);
  onEvent?.(`[WAKE] Goal '${goalId}': ${ended.outcome}${ended.status ? ` (${ended.status})` : ""}.${ended.detail ? ` ${ended.detail}` : ""}${ended.outcome === "released" ? " The event may be sent again." : ""}`);
  return ended;
}

/** `sdd goal wake`: one event, until every goal that waits for it went as far as it gets. Throws `WakeupRefused` for one that is no valid event. */
export async function handleGoalWakeEvent(opts: GoalWakeOptions): Promise<GoalWakeResult> {
  if (!opts.dryRun) checkSettings(opts); // Before anything is claimed
  const { result, claims } = acceptWakeup(opts);
  for (const claim of claims) result.goals.push(await dispatchClaim(opts, claim));
  return result;
}

// --- A server for them --------------------------------------------------------------------------------------------------------

export interface GoalWatchOptions extends WakeContext {
  /** Of the webhook. Every event has to prove that it knows it. */
  secret: string;
  host?: WatchHost;
  /** 0: any that is free. */
  port?: number;
  /** Left out: both. */
  provider?: WakeupProvider;
  maxPending?: number;
}

export interface GoalWatchServer {
  url: string;
  port: number;
  /** How many accepted events wait for the one that is being dealt with. */
  pending: () => number;
  /** Resolves when nothing waits and nothing runs. */
  idle: () => Promise<void>;
  /** Takes no more events and gives back those that wait. Resolves when the goal that runs has ended. */
  stop: () => Promise<void>;
}

export const DEFAULT_WATCH_PORT = 4174;
const SLOW_CLIENT_SECONDS = 30;

/**
 * `sdd goal watch`: `POST /webhook` on this computer only, one goal after another. It answers as soon as an event is written
 * down, so the provider does not wait for the goal.
 */
export function startGoalWatchServer(opts: GoalWatchOptions): GoalWatchServer {
  const { secret, host = WATCH_HOSTS[0], port = DEFAULT_WATCH_PORT, maxPending = MAX_PENDING_WAKEUPS, onEvent } = opts;
  if (!WATCH_HOSTS.includes(host)) throw new Error(`sdd goal watch listens on this computer only: ${WATCH_HOSTS.join(" or ")}, not '${String(host)}'.`);
  if (!secret.trim()) throw new Error("sdd goal watch needs the secret of the webhook. It is empty.");
  checkSettings(opts); // So that a mistake is seen now and not at the first event

  const queue: Claim[][] = [];
  let running: Promise<void> | null = null;
  let isStopped = false;
  const pump = (): void => {
    const claims = running || isStopped ? undefined : queue.shift();
    if (!claims) return;
    running = (async () => {
      for (const claim of claims) {
        try {
          if (isStopped) releaseClaims([claim]);
          else await dispatchClaim(opts, claim);
        } catch (err) {
          onEvent?.(`[WAKE] Goal '${claim.goalId}': ${messageOf(err)}`); // The next event must not wait for ever
        }
      }
    })().finally(() => {
      running = null;
      pump();
    });
  };

  const answer = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): Response =>
    new Response(`${JSON.stringify(body)}\n`, { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });

  const receive = async (req: Request): Promise<Response> => {
    if (new URL(req.url).pathname !== "/webhook") return answer(404, { error: "There is only POST /webhook." });
    if (req.method !== "POST") return answer(405, { error: "There is only POST /webhook." }, { Allow: "POST" });
    const tooLarge = () => new WakeupRefused(413, `The event is larger than ${MAX_WAKEUP_BODY_BYTES} bytes.`);
    if (Number(req.headers.get("content-length") ?? 0) > MAX_WAKEUP_BODY_BYTES) throw tooLarge(); // Before any of it is read
    const header = (name: string) => req.headers.get(name);
    const provider = header("x-github-event") ? "github" : header("x-gitlab-event") || header("x-gitlab-token") ? "gitlab" : null;
    if (!provider || (opts.provider && provider !== opts.provider)) throw new WakeupRefused(401, "The event is of no provider that this webhook is for.");
    const rawBody = await readBounded(req.body);
    if (!rawBody) throw tooLarge();
    if (isStopped) return answer(503, { error: "The server is stopping." });

    // From here on nothing waits, so no other request gets in between the look at the queue and the place in it
    const { result, claims } = acceptWakeup({
      ...opts, rawBody, provider, dryRun: false, signature: header("x-hub-signature-256"), token: header("x-gitlab-token"), eventType: provider === "github" ? header("x-github-event") : null,
      // GitLab gives events that caused each other the same event id, but this one only to the same event
      deliveryId: header(provider === "github" ? "x-github-delivery" : "idempotency-key"),
    });
    for (const goalId of result.unreadableGoals) onEvent?.(`[WAKE] The database of goal '${goalId}' cannot be read, so nobody knows whether it waits for this event.`);
    const seen = { reason: result.reason, unreadableGoals: result.unreadableGoals.length };
    if (claims.length === 0) return answer(200, { status: result.goals.length > 0 ? "duplicate" : "ignored", ...seen });
    if (queue.length >= maxPending) {
      releaseClaims(claims);
      return answer(429, { error: `${queue.length} events are waiting already. Send it again later.` }, { "Retry-After": "60" });
    }
    queue.push(claims);
    pump();
    return answer(202, { status: "accepted", goals: claims.map((claim) => claim.goalId), ...seen });
  };

  const server = Bun.serve({
    hostname: host,
    port,
    idleTimeout: SLOW_CLIENT_SECONDS,
    fetch: async (req) => {
      try {
        return await receive(req);
      } catch (err) {
        // What was not read of an event that is too large is still on its way, and must not be taken for the next one
        if (err instanceof WakeupRefused) return answer(err.status, { error: err.message }, err.status === 413 ? { Connection: "close" } : {});
        onEvent?.(`[WAKE] An event could not be looked at: ${messageOf(err)}`);
        return answer(503, { error: "The event could not be looked at now. Send it again later." });
      }
    },
  });
  const boundPort = server.port ?? port;
  const idle = async (): Promise<void> => {
    while (running) await running;
  };
  return {
    url: `http://${host === "::1" ? "[::1]" : host}:${boundPort}/webhook`,
    port: boundPort,
    pending: () => queue.length,
    idle,
    stop: async () => {
      isStopped = true;
      const waiting = queue.splice(0).flat();
      try {
        releaseClaims(waiting);
      } finally {
        await server.stop(true);
        await idle();
      }
    },
  };
}
