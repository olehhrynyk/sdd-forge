import { readLockfileHashes } from "./factory/lockfiles.ts";
import { isApprovalTtl, MAX_APPROVAL_TTL_HOURS, MAX_PARALLEL_GROUPS, VALID_OBSERVER_MODES } from "./goal/spec.ts";
import { isStopAt } from "./goal/stop-clock.ts";
import { type GoalDeliveryMode, type ObserverMode, RECORD_EVIDENCE_MODES, type RecordEvidenceMode } from "./goal/types.ts";
import { isUnattendedMaxCost, isUnattendedMaxRuns, MAX_UNATTENDED_COST_24H_USD, MAX_UNATTENDED_RUNS_24H } from "./goal/unattended-limits.ts";
import { WATCH_HOSTS, type WatchHost } from "./goal/wakeup-match.ts";
import type { ContainmentRequest } from "./sandbox/contained.ts";
import { IMAGE_RE, REMOTE_NODE_NAME_RE } from "./sandbox/settings.ts";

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
const GOAL_SWITCHES = ["json", "allow-same-vendor-review", "no-proof-cache", "architect", "ack-baseline-pass", "allow-pin-update", "auto-resolve-conflicts", "queue-ablations", "ablate-all", "write-inbox", "unattended", "dry-run"] as const;
export type GoalSwitch = (typeof GOAL_SWITCHES)[number];
/** Of `sdd factory garden`. One of them starts another program, so `--ast-grep=false` must not switch it on. */
const GARDEN_SWITCHES = ["emit-plan", "propose-rules", "ast-grep", "json"] as const;
/** On when it is left out, so its value is read exactly in every command that has it. */
const TIE_BREAKER = "review-tie-breaker";

/** Where the commands of the project run. They only make stricter what the computer, the project and the goal require. */
const CONTAINMENT = ["isolation", "sandbox", "sandbox-runtime", "sandbox-image", "remote-node"];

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
      "vcs", "vcs-transport", "actor", "max-cost", "max-cost-usd", "max-tokens", "timeout", "silence-timeout",
      ...CONTAINMENT,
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
  observe: { value: ["path", "source"], toggle: [] },
  goal: {
    value: [
      "id", "root", "title", "goal", "base", "driver", "implementer-driver", "reviewer-driver",
      "verifier-driver", "model", "effort", "preset", "max-cost", "max-cost-usd", "max-base-refreshes", "max-parallel",
      "gate", "actor", "note", "command", "pin", "reporter-kind", "reporter-out", "test-ids",
      "delivery", "provider", "remote", "group", "allow-manifests", "allow-lockfile-hash", "observer-mode", "record-evidence", "stop-at",
      "days", "write", "expect-sha", "expires-in", "max-runs-24h", "max-cost-24h", "event", "secret-env", "signature", "token", "delivery-id", "event-type", "host", "port", "resolver", ...CONTAINMENT,
    ],
    toggle: [...GOAL_SWITCHES, TIE_BREAKER],
  },
  // Everything from `mapping` on is for `reconcile compare` and the commands next to it. src/reconcile/command.ts says which command has which.
  reconcile: {
    value: [
      "contract", "db", "initiative", "root", "mapping", "out", "cut-off", "run", "ledger", "started", "finished", "mode", "group", "table", "target",
      "slices", "freeze-ms", "notes", "rule", "by", "because", "inventory", "lineage", "deps", "sf-lineage", "get-lineage", "dbt", "odcs", "manual",
      "impact", "loader-config", "freeze-window", "rollback-plan", "engine", "reladiff",
    ],
    // `--schemas` alone is for the contract, and `inventory-sql --schemas A,B` names schemas.
    toggle: ["schemas", "json", "no-audit", "rehearsal", "allow-values"],
  },
  // Those of `odps compare`. src/data-product/command.ts reads them.
  odps: { value: ["since", "contracts", "exclude", "sarif"], toggle: ["strict", "json"] },
};

/** Every flag read by `src/cli.ts` (kept complete by tests/cli-flags.test.ts). */
export const ALL_FLAGS = new Set<string>([
  "ablate", "ablate-all", "ack-baseline-pass", "actor", "all", "all-pending", "all-skills", "allow-actions", "allow-guardrail-edit",
  "allow-lockfile-hash", "allow-manifests", "allow-pin-update", "allow-same-vendor-review", "allow-unknown",
  "answerer-driver", "answers-json", "apply", "approve", "architect", "ast-grep", "auto-approve", "auto-resolve-conflicts", "autonomous", "base", "cache-dir",
  "catalog", "check", "command", "context-graph", "continue", "contract", "control", "critique", "dag", "dag-out", "days", "db", "delivery", "delivery-id", "domain", "done",
  "driver", "dry-run", "effort", "emit-constraints", "emit-plan", "engine", "event", "event-type", "expect-sha", "expires-in", "export", "factory", "factory-runner", "file",
  "fixtures", "force", "from", "gate", "goal", "group", "hook", "host", "id", "if-changed", "implementer-driver", "incidents",
  "init-template", "initiative", "initiatives", "install-hook", "isolation", "json", "judge-driver", "live", "max-base-refreshes", "max-concurrent",
  "max-cost", "max-cost-24h", "max-cost-usd", "max-parallel", "max-proposals", "max-runs-24h", "max-tokens", "max-usd", "max-workers", "min-runs", "min-score", "model",
  "name", "no-audit", "no-cache", "no-proof-cache", "no-run", "no-sessions", "note", "observer-mode", "offline", "open", "out", "overwrite", "pack", "packs", "path", "pin", "pinned",
  "port", "pr", "preflight", "preset", "private", "profile", "project", "propose-deprecate", "propose-rules", "provider", "qa-mode", "queue-ablations", "quiet", "reason", "record-evidence", "refresh",
  "remote", "remote-node", "replace-existing", "reporter-kind", "reporter-out", "requirements", "resolver", "review-phases", TIE_BREAKER, "reviewer-driver", "root", "rung", "runtimes", "sandbox",
  "sandbox-image", "sandbox-runtime", "schemas", "scope", "scout-hook", "scout-skills", "secret-env", "self-improve", "signature", "silence-timeout", "sizes",
  "skeptic-driver", "skill-scout", "skip-disk", "skip-gatekeepers", "source", "sources", "spec-engine",
  "spec-engines", "stage", "staged", "status", "stdin", "stop-at", "strict", "tags", "target", "task", "test-ids", "text", "timeout",
  "title", "token", "ts", "type", "unattended", "undo-tier", "update-baseline", "upgrade", "url", "use", "vcs", "vcs-transport",
  "verifier-driver", "web", "write", "write-inbox", "yes",
  // Of `reconcile`
  "run", "ledger", "started", "finished", "mode", "table", "slices", "freeze-ms", "notes", "rule", "by", "because", "inventory", "lineage",
  "deps", "sf-lineage", "get-lineage", "dbt", "odcs", "manual", "impact", "loader-config", "freeze-window", "rollback-plan", "rehearsal", "allow-values", "mapping", "cut-off", "reladiff",
]);

/** These never take a value, so the word after them is an argument: `sdd fix --no-run "Wrong total"`. */
export const SWITCHES = new Set(["emit-plan", "propose-rules", "ast-grep", "no-run", "done", "yes", "dry-run", "continue", "private", "rehearsal", "allow-values"]);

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

/** What `--isolation`, `--sandbox`, `--sandbox-runtime`, `--sandbox-image` and `--remote-node` ask for. A mistyped one must not mean "no container". */
function parseContainment(flags: Record<string, string | boolean>): { values: ContainmentRequest; problems: string[] } {
  const problems: string[] = [];
  const oneOf = <T extends string>(flag: string, values: readonly T[]): T | undefined => {
    const raw = flags[flag];
    if (raw === undefined) return undefined;
    const value = typeof raw === "string" ? values.find((v) => v === raw.trim().toLowerCase()) : undefined;
    if (value === undefined && typeof raw === "string") problems.push(`Invalid --${flag} '${raw}'. Expected: ${values.join(" | ")}.`);
    else if (value === undefined) problems.push(`Option '--${flag}' needs a value.`);
    return value;
  };
  const isolation = oneOf("isolation", ["host", "contained"]);
  const sandbox = oneOf("sandbox", ["host", "docker", "podman"]);
  const sandboxRuntime = oneOf("sandbox-runtime", ["runc", "runsc"]);
  const image = flags["sandbox-image"];
  const sandboxImage = typeof image === "string" ? image.trim() : undefined;
  if (image !== undefined && sandboxImage === undefined) problems.push("Option '--sandbox-image' needs a value.");
  else if (sandboxImage !== undefined && !IMAGE_RE.test(sandboxImage)) problems.push(`Invalid --sandbox-image '${String(image)}'. Expected: the name of an image, for example sdd-forge-worker@sha256:<64 hexadecimal digits>.`);
  if (isolation === "host" && sandbox !== undefined && sandbox !== "host") problems.push(`--isolation host and --sandbox ${sandbox} contradict each other.`);
  if (isolation === "contained" && sandbox === "host") problems.push("--isolation contained and --sandbox host contradict each other.");
  const node = flags["remote-node"];
  const remoteNode = typeof node === "string" ? node.trim() : undefined;
  if (node !== undefined && remoteNode === undefined) problems.push("Option '--remote-node' needs a value.");
  else if (remoteNode !== undefined && !REMOTE_NODE_NAME_RE.test(remoteNode)) problems.push(`Invalid --remote-node '${String(node)}'. Expected: the name of an entry in remotes.yaml of this computer, and no address.`);
  if (remoteNode !== undefined && (isolation === "host" || sandbox === "host")) problems.push(`--remote-node and ${isolation === "host" ? "--isolation" : "--sandbox"} host contradict each other.`);
  const values = Object.entries({ isolation, sandbox, sandboxRuntime, sandboxImage, remoteNode }).filter(([, value]) => value !== undefined);
  return { values: Object.fromEntries(values) as ContainmentRequest, problems };
}

export function readContainmentFlags(flags: Record<string, string | boolean>): ContainmentRequest {
  const { values, problems } = parseContainment(flags);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return values;
}

export interface GoalFlagValues extends ContainmentRequest {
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
  /** The commit that a person looked at. An approval of another one is refused. */
  expectSha?: string;
  /** SHA-256 by the path of the lockfile. */
  allowLockfileHashes?: Record<string, string>;
  /** What all unattended goals together may do in 24 hours. Can only lower what the computer and the project allow. */
  maxRuns24h?: number;
  maxCost24hUsd?: number;
  /** The variable that has the secret of the webhook, never the secret itself. */
  secretEnv?: string;
  /** Where `watch` listens. */
  watchHost?: WatchHost;
  watchPort?: number;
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
  const secretEnv = flags["secret-env"];
  // Without what was given: it may be the secret itself
  if (typeof secretEnv === "string" && !ENV_NAME_RE.test(secretEnv)) problems.push("Invalid --secret-env. Expected: the name of the environment variable that has the secret of the webhook, for example SDD_WEBHOOK_SECRET.");
  const maxCost = read("max-cost", "a number of US dollars, for example 5.0", usd);
  const maxCostUsd = read("max-cost-usd", "a number of US dollars, for example 5.0", usd);
  const containment = parseContainment(flags);
  // Without a value it is reported already
  problems.push(...containment.problems.filter((problem) => !problem.endsWith("needs a value.")));
  return {
    values: {
      ...containment.values,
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
      // In full: another commit with the same first digits is made in minutes
      expectSha: read("expect-sha", "the full id of the commit, 40 or 64 hexadecimal digits", (raw) => (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(raw) ? raw.toLowerCase() : undefined)),
      allowLockfileHashes,
      maxRuns24h: read("max-runs-24h", `a whole number from 1 to ${MAX_UNATTENDED_RUNS_24H}`, (raw) => (/^\d+$/.test(raw) && isUnattendedMaxRuns(Number(raw)) ? Number(raw) : undefined)),
      maxCost24hUsd: read("max-cost-24h", `a number of US dollars from 0 to ${MAX_UNATTENDED_COST_24H_USD}, for example 25`, (raw) => {
        const amount = usd(raw);
        return isUnattendedMaxCost(amount) ? amount : undefined;
      }),
      secretEnv: typeof secretEnv === "string" ? secretEnv : undefined,
      watchHost: read("host", `${WATCH_HOSTS.join(" or ")}, because it listens on this computer only`, (raw) => WATCH_HOSTS.find((host) => host === raw)),
      watchPort: read("port", "a whole number from 0 to 65535", (raw) => (/^\d{1,5}$/.test(raw) && Number(raw) <= 65_535 ? Number(raw) : undefined)),
    },
    problems,
  };
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The secret of the webhook. An empty one would let everybody in, so it is as wrong as none. */
export function readWebhookSecret(name: string, env: Record<string, string | undefined> = process.env): string {
  const secret = env[name];
  if (!secret?.trim()) throw new Error(`The environment variable '${name}' of --secret-env is ${secret === undefined ? "not set" : "empty"}. It has to have the secret of the webhook.`);
  return secret;
}

const RUNS_AGENTS = ["driver", "implementer-driver", "reviewer-driver", "verifier-driver", "model", "effort", "preset"];
const LIMITS_24H = ["unattended", "max-runs-24h", "max-cost-24h"];
const EVENT_COMMANDS: Record<string, string[]> = {
  wake: [...RUNS_AGENTS, ...LIMITS_24H, ...CONTAINMENT, "root", "json", "provider", "event", "event-type", "delivery-id", "signature", "token", "secret-env", "dry-run"],
  watch: [...RUNS_AGENTS, ...LIMITS_24H, ...CONTAINMENT, "root", "json", "provider", "secret-env", "host", "port"],
};
/** Flags that only some commands of `sdd goal` have. In any other they would look as if they had done something. */
const ONLY_FOR: Record<string, string[]> = {
  ...Object.fromEntries(LIMITS_24H.map((flag) => [flag, ["plan", "run", "resume", "wake", "watch"]])),
  ...Object.fromEntries(CONTAINMENT.map((flag) => [flag, ["plan", "approve", "run", "resume", "wake", "watch"]])),
  ...Object.fromEntries(["event", "event-type", "delivery-id", "signature", "token"].map((flag) => [flag, ["wake"]])),
  "dry-run": ["wake", "resolve"],
  "expect-sha": ["approve"],
  write: ["board"],
  resolver: ["resolve"],
  "secret-env": ["wake", "watch"],
  host: ["watch"],
  port: ["watch"],
};

/** What does not go together in one command of `sdd goal`. */
function combinationProblems(subcommand: string, flags: Record<string, string | boolean>, positionals: string[]): string[] {
  const has = (flag: string) => Object.hasOwn(flags, flag);
  const problems = Object.entries(ONLY_FOR)
    .filter(([flag, commands]) => has(flag) && !commands.includes(subcommand))
    .map(([flag, commands]) => `--${flag} is not for 'sdd goal ${subcommand}', only for: ${commands.map((name) => `sdd goal ${name}`).join(", ")}.`);
  if (subcommand === "plan" && !has("architect") && LIMITS_24H.some(has)) problems.push("The limits of unattended goals are for 'sdd goal plan --architect': without it no agent runs.");
  if (subcommand === "plan" && !has("architect") && CONTAINMENT.some(has)) problems.push("--isolation and --sandbox are for 'sdd goal plan --architect': without it nothing runs.");
  if (subcommand === "approve" && flags.gate !== "gate_plan" && CONTAINMENT.some(has)) problems.push("--isolation and --sandbox are for 'sdd goal approve --gate gate_plan', which tries out the checks of the plan. No other gate runs anything.");
  if (subcommand === "approve" && has("expect-sha") && (flags.gate === "gate_plan" || flags.gate === "gate_oss_adoption")) problems.push(`--expect-sha is about a candidate, and '${String(flags.gate)}' is approved before there is one.`);
  if (subcommand === "board") problems.push(...Object.keys(flags).filter((flag) => !["root", "json", "days", "write"].includes(flag) && !GLOBAL_FLAGS.includes(flag) && !Object.hasOwn(ONLY_FOR, flag)).map((flag) => `--${flag} is not for 'sdd goal board'.`));
  const resolverFlags = subcommand === "resolvers" ? ["root", "json"] : subcommand === "resolve" ? ["root", "json", "id", "resolver", "dry-run"] : null;
  if (resolverFlags) problems.push(...Object.keys(flags).filter((flag) => !resolverFlags.includes(flag) && !GLOBAL_FLAGS.includes(flag) && !Object.hasOwn(ONLY_FOR, flag)).map((flag) => `--${flag} is not for 'sdd goal ${subcommand}'.`));
  if (subcommand === "resolvers" && (positionals.length > 3 || (positionals.length === 3 && positionals[2] !== "list"))) problems.push(`'sdd goal resolvers' shows the resolvers of this computer and takes nothing but 'list' ('${positionals.at(-1)}').`);
  const allowed = Object.hasOwn(EVENT_COMMANDS, subcommand) ? EVENT_COMMANDS[subcommand] : null;
  if (!allowed) return problems;
  problems.push(...Object.keys(flags).filter((flag) => !allowed.includes(flag) && !GLOBAL_FLAGS.includes(flag) && !Object.hasOwn(ONLY_FOR, flag)).map((flag) => `--${flag} is not for 'sdd goal ${subcommand}'.`));
  if (positionals.length > 2) problems.push(`'sdd goal ${subcommand}' finds the goals that wait for the pull request itself, so it takes no goal id ('${positionals[2]}').`);
  if (flags.unattended === "false") problems.push(`'sdd goal ${subcommand}' is always unattended.`);
  if (subcommand === "watch") return has("secret-env") ? problems : [...problems, "'sdd goal watch' needs --secret-env <NAME>, the environment variable with the secret of the webhook."];
  if (!has("event")) problems.push("'sdd goal wake' needs --event <file>, or --event - to read the event from the standard input.");
  if (has("signature") && has("token")) problems.push("--signature is of GitHub and --token of GitLab, so an event has only one of them.");
  if ((has("signature") && flags.provider === "gitlab") || (has("token") && flags.provider === "github")) problems.push("--signature is of GitHub and --token of GitLab, which is not the --provider.");
  if ((has("signature") || has("token")) && !has("secret-env")) problems.push("--signature and --token are compared with a secret, so they need --secret-env <NAME>. Without it nothing would be checked.");
  if (has("secret-env") && !has("signature") && !has("token")) problems.push("--secret-env needs what came with the event: --signature <X-Hub-Signature-256> of GitHub, or --token <X-Gitlab-Token> of GitLab.");
  return problems;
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

/** With one message for each that is neither on nor off. */
function parseGardenSwitches(flags: Record<string, string | boolean>): { values: Record<(typeof GARDEN_SWITCHES)[number], boolean>; problems: string[] } {
  const problems = GARDEN_SWITCHES.filter((name) => typeof flags[name] === "string" && flags[name] !== "true" && flags[name] !== "false").map((name) => `Invalid --${name} '${String(flags[name])}'. Expected: --${name}, --${name}=true or --${name}=false.`);
  const on = (name: (typeof GARDEN_SWITCHES)[number]): boolean => flags[name] === true || flags[name] === "true";
  return { values: { "emit-plan": on("emit-plan"), "propose-rules": on("propose-rules"), "ast-grep": on("ast-grep"), json: on("json") }, problems };
}

export function readGardenSwitches(flags: Record<string, string | boolean>): Record<(typeof GARDEN_SWITCHES)[number], boolean> {
  const { values, problems } = parseGardenSwitches(flags);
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
  if (command === "fix" || command === "factory") problems.push(...parseContainment(flags).problems.filter((problem) => !problems.includes(problem)));
  if (command !== "goal") return problems;
  // `--allow-pin-update "$EMPTY"` leaves the switch without the value that was meant for it
  if (positionals.includes("")) problems.push("An argument of 'goal' is empty.");
  const [, subcommand] = positionals;
  if (subcommand && !GLOBAL_FLAGS.some((flag) => flags[flag])) problems.push(...combinationProblems(subcommand, flags, positionals));
  return [...problems, ...parseGoalFlags(flags).problems, ...parseGoalSwitches(flags).problems];
}
