import type { GoalGroupDeliveryPhase, GoalGroupRecord, GoalRunRecord } from "./types.ts";

/**
 * Which pull request a goal waits for, and whether that is the one an event is about. Asked twice: of a copy of the goal's
 * database when the event comes in, and once more under the owner lock, because the goal can have moved on in between.
 */

export interface PullRequestRef {
  provider: "github" | "gitlab";
  /** `<host>/<path>` in small letters, as `canonicalWebRepository` gives it. */
  repository: string;
  prId: string;
}

/** What has to be still true when a goal is woken. Otherwise nothing happens. */
export interface GoalWakeupExpectation extends PullRequestRef {
  runId: string;
  planRevision: number;
  /** The group whose pull request it is. Null for a goal with one pull request. */
  groupId: string | null;
}

/** `<host>/<path>` in small letters of the web address of a repository. Throws for anything else: a folder, another protocol, a login in it. */
export function canonicalWebRepository(address: unknown): string {
  const url = typeof address === "string" && URL.canParse(address) ? new URL(address) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname) throw new Error("The event does not name its repository with an http(s) address.");
  if (url.username || url.password || url.search || url.hash) throw new Error("The address of the event's repository has more in it than a host and a path.");
  const parts = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (parts.length < 2 || parts.some((part) => !/^[\w.~+-]+$/.test(part) || part === "." || part === "..")) throw new Error("The address of the event's repository has no owner and name.");
  return `${url.host}/${parts.join("/")}`.toLowerCase();
}

/**
 * Whether the repository that is saved with a goal is the one of an event. A saved one without a host, or a folder, is none
 * that an event can name. One that was saved from an SSH remote does not know the port of the website.
 */
export function isSameRepository(saved: string | null | undefined, observed: string): boolean {
  if (!saved || saved.startsWith("/") || saved.includes("\\") || saved.split("/").length < 3) return false;
  const known = saved.toLowerCase();
  return known === observed || (!/^[^/]*:\d+\//.test(known) && known === observed.replace(/^([^/]*):\d+\//, "$1/"));
}

const AWAITED: ReadonlySet<GoalGroupDeliveryPhase | undefined> = new Set(["pr_open", "retarget_pending"]);

/** The place in a goal where this pull request is waited for. Null: nowhere, whatever it was before. */
export function awaitedPullRequest(run: GoalRunRecord | null, groups: GoalGroupRecord[], pr: PullRequestRef): { groupId: string | null } | null {
  if (!run || run.prProvider !== pr.provider || !isSameRepository(run.prRepo, pr.repository)) return null;
  if (run.deliveryMode !== "mode_a_prs") return run.deliveryPhase === "pr_open" && run.prId === pr.prId ? { groupId: null } : null;
  if (run.deliveryPhase !== "groups_active") return null;
  const group = groups.find((g) => g.runId === run.runId && g.planRevision === run.planRevision && g.prId === pr.prId && AWAITED.has(g.deliveryPhase));
  return group ? { groupId: group.groupId } : null;
}

/** Why a wakeup is about something that is over. Null: the goal still waits for exactly that pull request. */
export function staleWakeupReason(run: GoalRunRecord | null, groups: GoalGroupRecord[], expected: GoalWakeupExpectation): string | null {
  const about = `PR #${expected.prId} of ${expected.repository}`;
  if (!run) return `The goal has no run, so it does not wait for ${about}.`;
  if (run.runId !== expected.runId || run.planRevision !== expected.planRevision) return `The goal is at another run or plan than the one that opened ${about}.`;
  const awaited = awaitedPullRequest(run, groups, expected);
  if (!awaited || awaited.groupId !== expected.groupId) return `The goal does not wait for ${about} any more (${run.deliveryPhase ?? "none"}).`;
  return null;
}

/** Where `sdd goal watch` may listen: only on this computer. What comes from outside has to go through a tunnel or a proxy of the operator. */
export const WATCH_HOSTS = ["127.0.0.1", "::1"] as const;
export type WatchHost = (typeof WATCH_HOSTS)[number];
