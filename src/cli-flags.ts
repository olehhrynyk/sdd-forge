import { readLockfileHashes } from "./factory/lockfiles.ts";
import { isApprovalTtl, MAX_APPROVAL_TTL_HOURS, MAX_PARALLEL_GROUPS, VALID_OBSERVER_MODES } from "./goal/spec.ts";
import { isStopAt } from "./goal/stop-clock.ts";
import { type GoalDeliveryMode, type ObserverMode, RECORD_EVIDENCE_MODES, type RecordEvidenceMode } from "./goal/types.ts";

/**
 * Rejects flags the CLI does not read, so a typo never silently falls back to a default.
 * Commands listed in `COMMAND_FLAGS` are checked exactly; the rest against every flag the CLI reads anywhere.
 */
interface CommandFlags {
  /** Flags that need a value. */
  value: string[];
  /** Flags that work with or without a value, or never take one. */
  toggle: string[];
}

/**
 * Switches of `sdd goal`. Some lift a protection, so their value is read exactly: `--allow-pin-update=false` is off, and
 * anything but true or false is an error instead of on.
 */
const GOAL_SWITCHES = ["json", "allow-same-vendor-review", "no-proof-cache", "architect", "ack-baseline-pass", "allow-pin-update", "auto-resolve-conflicts", "queue-ablations", "ablate-all", "write-inbox"] as const;
export type GoalSwitch = (typeof GOAL_SWITCHES)[number];
/** On when it is left out, so its value is read exactly in every command that has it. */
const TIE_BREAKER = "review-tie-breaker";

const COMMAND_FLAGS: Record<string, CommandFlags> = {
  onboard: {
    value: [
      "from", "domain", "name", "target", "title", "type", "profile", "packs", "runtimes", "spec-engine", "factory",
      "driver", "reviewer-driver", "rung", "vcs", "preset", "context-graph", "requirements", "goal",
    ],
    toggle: ["init-template", "install-hook", "use", "force", "skill-scout", "self-improve", "dry-run", "replace-existing", "yes"],
  },
  pipeline: {
    value: ["root", "from"],
    toggle: [],
  },
  compile: {
    value: ["root", "initiative", "runtimes", "spec-engines", "factory", "factory-runner"],
    toggle: ["check", "dry-run", "replace-existing"],
  },
  fix: {
    value: [
      "id", "root", "driver", "implementer-driver", "reviewer-driver", "verifier-driver", "model", "effort", "preset", "rung", "base",
      "vcs", "vcs-transport", "actor", "max-cost", "max-cost-usd", "max-tokens", "timeout", "silence-timeout", "sandbox",
      "sandbox-runtime",
    ],
    toggle: ["no-run", "done", "approve", "yes", "auto-approve", "force", "preflight", "dag", TIE_BREAKER],
  },
  cost: {
    value: ["root", "days", "driver", "implementer-driver", "reviewer-driver", "answerer-driver", "verifier-driver", "model", "effort", "preset", "initiative", "sizes"],
    toggle: ["json", "no-sessions"],
  },
  models: {
    value: ["root", "driver", "implementer-driver", "reviewer-driver", "answerer-driver", "verifier-driver", "model", "effort", "preset"],
    toggle: ["json", "refresh"],
  },
  stack: {
    value: ["root", "runtimes", "spec-engines", "factory", "factory-runner", "context-graph", "packs"],
    toggle: ["all", "replace-existing"],
  },
  observe: { value: ["path"], toggle: [] },
  goal: {
    value: [
      "id", "root", "title", "goal", "base", "driver", "implementer-driver", "reviewer-driver",
      "verifier-driver", "model", "effort", "preset", "max-cost", "max-cost-usd", "max-base-refreshes", "max-parallel",
      "gate", "actor", "note", "command", "pin", "reporter-kind", "reporter-out", "test-ids",
      "delivery", "provider", "remote", "group", "allow-manifests", "allow-lockfile-hash", "observer-mode", "record-evidence", "stop-at",
      "days", "expires-in",
    ],
    toggle: [...GOAL_SWITCHES, TIE_BREAKER],
  },
  // `mapping`, `out` and `cut-off` are those of `reconcile compare`. src/reconcile/command.ts reads them.
  reconcile: { value: ["contract", "db", "initiative", "root", "mapping", "out", "cut-off"], toggle: ["schemas", "json", "no-audit"] },
  // Those of `odps compare`. src/data-product/command.ts reads them.
  odps: { value: ["since", "contracts", "exclude", "sarif"], toggle: ["strict", "json"] },
};

/** Every flag read by `src/cli.ts` (kept complete by tests/cli-flags.test.ts). */
export const ALL_FLAGS = new Set<string>([
  "ablate", "ablate-all", "ack-baseline-pass", "actor", "all", "all-pending", "all-skills", "allow-actions", "allow-guardrail-edit",
  "allow-lockfile-hash", "allow-manifests", "allow-pin-update", "allow-same-vendor-review", "allow-unknown",
  "answerer-driver", "answers-json", "apply", "approve", "architect", "auto-approve", "auto-resolve-conflicts", "autonomous", "base", "cache-dir",
  "catalog", "check", "command", "context-graph", "continue", "contract", "control", "critique", "dag", "dag-out", "days", "db", "delivery", "domain", "done",
  "driver", "dry-run", "effort", "emit-constraints", "emit-plan", "engine", "expires-in", "export", "factory", "factory-runner", "file",
  "fixtures", "force", "from", "gate", "goal", "group", "hook", "id", "if-changed", "implementer-driver", "incidents",
  "init-template", "initiative", "initiatives", "install-hook", "json", "judge-driver", "live", "max-base-refreshes", "max-concurrent",
  "max-cost", "max-cost-usd", "max-parallel", "max-proposals", "max-tokens", "max-usd", "max-workers", "min-runs", "min-score", "model",
  "name", "no-audit", "no-cache", "no-proof-cache", "no-run", "no-sessions", "note", "observer-mode", "offline", "open", "out", "overwrite", "pack", "packs", "path", "pin", "pinned",
  "port", "pr", "preflight", "preset", "profile", "project", "propose-deprecate", "provider", "qa-mode", "queue-ablations", "quiet", "reason", "record-evidence", "refresh",
  "remote", "replace-existing", "reporter-kind", "reporter-out", "requirements", "review-phases", TIE_BREAKER, "reviewer-driver", "root", "rung", "runtimes", "sandbox",
  "sandbox-runtime", "schemas", "scope", "scout-hook", "scout-skills", "self-improve", "silence-timeout", "sizes",
  "skeptic-driver", "skill-scout", "skip-disk", "skip-gatekeepers", "source", "sources", "spec-engine",
  "spec-engines", "stage", "staged", "status", "stdin", "stop-at", "strict", "tags", "target", "task", "test-ids", "text", "timeout",
  "title", "ts", "type", "undo-tier", "update-baseline", "upgrade", "url", "use", "vcs", "vcs-transport",
  "verifier-driver", "web", "write-inbox", "yes",
]);

/** These never take a value, so the word after them is an argument: `sdd fix --no-run "Wrong total"`. */
export const SWITCHES = new Set(["no-run", "done", "yes", "dry-run", "continue"]);

const GLOBAL_FLAGS = ["help", "h", "version"];
/** These parse and validate their own arguments. */
const SELF_PARSING_COMMANDS = new Set(["qa", "mcp", "help"]);

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

function closestFlag(flag: string, candidates: string[]): string | undefined {
  const scored = candidates
    .map((c) => ({ c, d: flag.split("-").includes(c) || c.split("-").includes(flag) ? 1 : editDistance(flag, c) }))
    .sort((x, y) => x.d - y.d);
  return scored[0] && scored[0].d <= Math.max(2, Math.floor(flag.length / 3)) ? scored[0].c : undefined;
}

/** `local` is the short name of `local_handoff`, which plan.yaml uses. */
const DELIVERY_MODES: Record<string, GoalDeliveryMode> = { local: "local_handoff", local_handoff: "local_handoff", mode_b_pr: "mode_b_pr", mode_a_prs: "mode_a_prs" };
const MAX_DAYS = 3_650;
const PROVIDERS = ["github", "gitlab"] as const;

export interface GoalFlagValues {
  deliveryMode?: GoalDeliveryMode;
  deliveryProvider?: (typeof PROVIDERS)[number];
  /** The group that `approve`, `reopen` or `steer` is about. Undefined: the whole goal. */
  groupId?: string;
  maxBaseRefreshes?: number;
  maxParallelGroups?: number;
  maxCostUsd?: number;
  observerMode?: ObserverMode;
  recordEvidence?: RecordEvidenceMode;
  /** HH:MM, by the clock of this computer. */
  stopAt?: string;
  /** How far `scorecard`, `digest` and `mine` look back. */
  days?: number;
  /** For how many hours an approval counts. */
  expiresInHours?: number;
  /** SHA-256 by the path of the lockfile. */
  allowLockfileHashes?: Record<string, string>;
}

/** `<path>=<sha256>`, separated by commas. */
function parseLockfileHashes(raw: string): Record<string, string> {
  return readLockfileHashes(
    raw.split(",").map((entry) => {
      const at = entry.lastIndexOf("=");
      if (at === -1) throw new Error("Expected: <path>=<sha256>, for example bun.lock=<64 hexadecimal digits>, with commas between several.");
      return [entry.slice(0, at), entry.slice(at + 1)] as const;
    }),
  );
}

/** The values of `sdd goal` flags that decide where the work goes and what it may cost or change, with one message per wrong one. */
function parseGoalFlags(flags: Record<string, string | boolean>): { values: GoalFlagValues; problems: string[] } {
  const problems: string[] = [];
  const read = <T>(flag: string, expected: string, parse: (raw: string) => T | undefined): T | undefined => {
    const raw = flags[flag];
    if (typeof raw !== "string") return undefined; // Without a value it is reported already
    const value = parse(raw.trim());
    if (value === undefined) problems.push(`Invalid --${flag} '${raw}'. Expected: ${expected}.`);
    return value;
  };
  const usd = (raw: string) => (/^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : undefined);
  const hashes = flags["allow-lockfile-hash"];
  let allowLockfileHashes: Record<string, string> | undefined;
  try {
    if (typeof hashes === "string") allowLockfileHashes = parseLockfileHashes(hashes);
  } catch (err) {
    problems.push(`Invalid --allow-lockfile-hash '${hashes}'. ${err instanceof Error ? err.message : String(err)}`);
  }
  const maxCost = read("max-cost", "a number of US dollars, for example 5.0", usd);
  const maxCostUsd = read("max-cost-usd", "a number of US dollars, for example 5.0", usd);
  return {
    values: {
      deliveryMode: read("delivery", "local | mode_b_pr | mode_a_prs", (raw) => (Object.hasOwn(DELIVERY_MODES, raw) ? DELIVERY_MODES[raw] : undefined)),
      deliveryProvider: read("provider", PROVIDERS.join(" | "), (raw) => PROVIDERS.find((p) => p === raw)),
      groupId: read("group", "the id of a group in plan.yaml", (raw) => raw || undefined),
      maxBaseRefreshes: read("max-base-refreshes", "a whole number, 0 or more", (raw) => (/^\d{1,4}$/.test(raw) ? Number(raw) : undefined)),
      maxParallelGroups: read("max-parallel", `a whole number from 1 to ${MAX_PARALLEL_GROUPS}`, (raw) => (/^[1-9]\d?$/.test(raw) && Number(raw) <= MAX_PARALLEL_GROUPS ? Number(raw) : undefined)),
      maxCostUsd: maxCost ?? maxCostUsd,
      observerMode: read("observer-mode", [...VALID_OBSERVER_MODES].join(" | "), (raw) => [...VALID_OBSERVER_MODES].find((mode) => mode === raw)),
      recordEvidence: read("record-evidence", RECORD_EVIDENCE_MODES.join(" | "), (raw) => RECORD_EVIDENCE_MODES.find((mode) => mode === raw)),
      stopAt: read("stop-at", "a time of the day as HH:MM, for example 07:00", (raw) => (isStopAt(raw) ? raw : undefined)),
      days: read("days", `a whole number from 1 to ${MAX_DAYS}`, (raw) => (/^[1-9]\d{0,3}$/.test(raw) && Number(raw) <= MAX_DAYS ? Number(raw) : undefined)),
      expiresInHours: read("expires-in", `a whole number of hours from 1 to ${MAX_APPROVAL_TTL_HOURS}, for example 24`, (raw) => (/^\d+$/.test(raw) && isApprovalTtl(Number(raw)) ? Number(raw) : undefined)),
      allowLockfileHashes,
    },
    problems,
  };
}

function parseGoalSwitches(flags: Record<string, string | boolean>): { values: Record<GoalSwitch, boolean>; problems: string[] } {
  const problems: string[] = [];
  const values = Object.fromEntries(
    GOAL_SWITCHES.map((name) => {
      const raw = flags[name] ?? false;
      if (typeof raw === "string" && raw !== "true" && raw !== "false") problems.push(`Invalid --${name} '${raw}'. Expected: --${name}, --${name}=true or --${name}=false.`);
      return [name, raw === true || raw === "true"];
    }),
  ) as Record<GoalSwitch, boolean>;
  // It takes file names, but it reads like a switch
  const manifests = flags["allow-manifests"];
  if (typeof manifests === "string" && /^(?:true|false)$/i.test(manifests.trim())) problems.push(`Invalid --allow-manifests '${manifests}'. Expected: file names, for example package.json,package-lock.json.`);
  return { values, problems };
}

export function readGoalSwitches(flags: Record<string, string | boolean>): Record<GoalSwitch, boolean> {
  const { values, problems } = parseGoalSwitches(flags);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return values;
}

const tieBreakerProblem = (raw: string | boolean | undefined): string[] =>
  typeof raw === "string" && raw !== "true" && raw !== "false" ? [`Invalid --${TIE_BREAKER} '${raw}'. Expected: --${TIE_BREAKER}, --${TIE_BREAKER}=true or --${TIE_BREAKER}=false.`] : [];

/** Undefined when it is left out: then goal.yaml or the project decides. */
export function readTieBreakerFlag(flags: Record<string, string | boolean>): boolean | undefined {
  const raw = flags[TIE_BREAKER];
  if (tieBreakerProblem(raw).length > 0) throw new Error(tieBreakerProblem(raw)[0]);
  return raw === undefined ? undefined : raw === true || raw === "true";
}

export function readGoalFlags(flags: Record<string, string | boolean>): GoalFlagValues {
  const { values, problems } = parseGoalFlags(flags);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return values;
}

/**
 * What `--flag=` means, for example when a script puts in an empty variable: the flag without a value. Not for a switch whose
 * value is read exactly, where that would turn it on.
 */
export const readEmptyValue = (command: string, flag: string): string | true => (flag === TIE_BREAKER || (command === "goal" && GOAL_SWITCHES.some((name) => name === flag)) ? "" : true);

/** Returns one message per problem; empty when every flag is valid for `command`. */
export function findFlagProblems(
  command: string,
  flags: Record<string, string | boolean>,
  positionals: string[] = [],
): string[] {
  if (SELF_PARSING_COMMANDS.has(command)) return [];
  const spec = COMMAND_FLAGS[command];
  const candidates = spec ? [...spec.value, ...spec.toggle] : [...ALL_FLAGS];
  const allowed = new Set([...candidates, ...GLOBAL_FLAGS]);
  const problems = positionals.filter((p) => /^-[a-z]/i.test(p)).map((p) => `Unknown option '${p}'.`);
  for (const [flag, value] of Object.entries(flags)) {
    if (!allowed.has(flag)) {
      const hint = closestFlag(flag, candidates);
      problems.push(`Unknown option '--${flag}' for '${command}'.${hint ? ` Did you mean '--${hint}'?` : ""}`);
    } else if (value === true && spec?.value.includes(flag)) {
      problems.push(`Option '--${flag}' needs a value.`);
    }
  }
  problems.push(...tieBreakerProblem(flags[TIE_BREAKER]));
  if (command !== "goal") return problems;
  // `--allow-pin-update "$EMPTY"` leaves the switch without the value that was meant for it
  if (positionals.includes("")) problems.push("An argument of 'goal' is empty.");
  return [...problems, ...parseGoalFlags(flags).problems, ...parseGoalSwitches(flags).problems];
}
