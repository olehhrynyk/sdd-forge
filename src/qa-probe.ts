import type { QaFindingInput, QaSkippedSurface, QaSurface } from "./qa-findings.ts";

export type QaFailure = Omit<QaFindingInput, "reproRuns" | "reproPassed">;

/**
 * What one attempt at a check showed. `notRun` is for a check that could not be done, which says nothing
 * about the product: it is never a finding, and never a pass.
 */
export type ProbeOutcome =
  | { passed: true; untested?: string }
  | { passed: false; failure: QaFailure }
  | { passed: false; notRun: string; budget?: "requests" | "time" };

export interface QaHttpResponse {
  ok: true;
  status: number;
  finalUrl: string;
  contentType: string;
  body: string;
  /** The body was longer than `max_artifact_bytes`, so `body` is only its start. */
  truncated: boolean;
  headers: Record<string, string>;
}

export interface QaHttpError {
  ok: false;
  failureClass: string;
  error: string;
  budget?: "requests" | "time";
}

/** A login for the API. Its value comes from an environment variable the operator names, never from a config file. */
export interface QaLogin {
  header: string;
  value: string;
  envName: string;
  /** The only origin it is sent to, also after a redirect. */
  origin: string;
}

export interface QaRequestOptions {
  json?: unknown;
  headers?: Record<string, string>;
  login?: QaLogin;
  followRedirects?: boolean;
}

export type QaRequest = (url: string, method: string, opts?: QaRequestOptions) => Promise<QaHttpResponse | QaHttpError>;

/** Names a few and counts the rest, so a long list stays readable. */
export function listSome(names: string[], max = 5): string {
  const unique = [...new Set(names)];
  return unique.length <= max ? unique.join(", ") : `${unique.slice(0, max).join(", ")} and ${unique.length - max} more`;
}

/**
 * Collects what a run found, what it checked and what it left out. A check is counted only when it gave
 * an answer. One that the config asked for and that gave none is listed as `required`.
 */
export class QaCheckLog {
  readonly findings: QaFindingInput[] = [];
  readonly skipped: QaSkippedSurface[] = [];
  readonly counts: Partial<Record<QaSurface, number>> = {};
  private readonly cut = new Map<string, { surface: QaSurface; budget: "requests" | "time"; required: boolean; labels: string[] }>();

  constructor(private readonly minReproRuns: number) {}

  ran(surface: QaSurface, checks = 1): void {
    if (checks > 0) this.counts[surface] = (this.counts[surface] ?? 0) + checks;
  }

  /** A reason not to run a check that the config asked for. */
  missed(surface: QaSurface, adapter: string, reason: string): void {
    this.skipped.push({ surface, adapter, reason, required: true });
  }

  /** Something the run did not cover, and that nobody asked for. */
  note(surface: QaSurface, adapter: string, reason: string): void {
    this.skipped.push({ surface, adapter, reason });
  }

  /**
   * Runs a check. A failure is repeated: only one that fails every time becomes `verified`, and one that
   * sometimes passes is `flaky`. `extra` marks a check that the tool added on its own.
   */
  async probe(
    surface: QaSurface,
    adapter: string,
    label: string,
    attempt: (run: number) => Promise<ProbeOutcome>,
    opts: { extra?: boolean } = {},
  ): Promise<boolean> {
    const first = await attempt(0);
    if (first.passed) {
      this.ran(surface);
      if (first.untested) this.missed(surface, adapter, first.untested);
      return true;
    }
    if ("notRun" in first) {
      this.leaveOut(surface, adapter, label, first, !opts.extra);
      return false;
    }

    this.ran(surface);
    let { failure } = first;
    let reproRuns = 1;
    let reproPassed = 0;
    while (reproRuns < this.minReproRuns) {
      const again = await attempt(reproRuns);
      if (!again.passed && "notRun" in again) {
        this.leaveOut(surface, adapter, `${label} (failed once, not repeated)`, again, true);
        break;
      }
      reproRuns++;
      if (again.passed) reproPassed++;
      else failure = again.failure;
    }
    this.findings.push({ ...failure, reproRuns, reproPassed });
    return false;
  }

  private leaveOut(surface: QaSurface, adapter: string, label: string, outcome: { notRun: string; budget?: "requests" | "time" }, required: boolean): void {
    if (!outcome.budget) {
      this.skipped.push({ surface, adapter, reason: outcome.notRun, ...(required ? { required } : {}) });
      return;
    }
    const key = `${surface}:${outcome.budget}:${required}`;
    const entry = this.cut.get(key) ?? { surface, budget: outcome.budget, required, labels: [] };
    entry.labels.push(label);
    this.cut.set(key, entry);
  }

  /** Adds what can only be said at the end: checks lost to a budget, and surfaces where nothing ran. */
  finish(configured: QaSurface[], budgets: { maxRequests: number; maxDurationMs: number }): void {
    for (const { surface, budget, required, labels } of this.cut.values()) {
      const limit =
        budget === "requests"
          ? `the limit of ${budgets.maxRequests} requests was reached (budgets.max_requests)`
          : `the limit of ${budgets.maxDurationMs} ms was reached (budgets.max_duration_ms)`;
      this.skipped.push({
        surface,
        adapter: "budget",
        reason: `${labels.length} check(s) did not run, because ${limit}: ${listSome(labels)}.`,
        ...(required ? { required } : {}),
      });
    }
    for (const surface of new Set(configured)) {
      if (this.counts[surface]) continue;
      const explained = this.skipped.some((entry) => entry.surface === surface) || this.findings.some((finding) => finding.surface === surface);
      this.missed(surface, "coverage", explained ? "No check ran here. The reasons are in this report." : "No check ran here: the config names a target, and nothing to check on it.");
    }
    if (configured.length === 0) {
      this.skipped.push({ surface: "all", adapter: "coverage", reason: "Nothing was tested: no surface is configured. Give a URL or a database, or a qa-target.yaml.", required: true });
    }
  }
}
