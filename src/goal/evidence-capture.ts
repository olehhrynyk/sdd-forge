import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createScopedPendingDir, ensureSelfGitignoredEvidenceDir, EVIDENCE_PRIVACY_DISCLAIMER, removeScopedPendingDir, scopedPendingDirPath } from "../qa-evidence.ts";
import { parseStrictBooleanFlag } from "../qa-cli.ts";
import { resolveConfinedRepoPath } from "../qa-findings.ts";
import { ContainerNotRemovedError } from "../sandbox/runner.ts";
import { readRegularFileBounded } from "../sandbox/workspace-stage.ts";
import { type AllowlistedArgvRunResult } from "../tools-runner.ts";
import { finishedArtifact, MAX_PASS_EVIDENCE_BYTES, MAX_PASS_VIDEOS_PER_RUN, MAX_RUN_EVIDENCE_BYTES, MAX_VIDEO_BYTES, MAX_VIDEOS_PER_RUN, reconcileStaleRecordings, sha256Of } from "./evidence-quota.ts";
import { substitutePort } from "./service-harness.ts";
import type { GoalStore } from "./store.ts";
import type { RecordEvidenceMode, VerificationBinding } from "./types.ts";

/**
 * The second run of a browser check, only to record it: of one that failed, and with `--record-evidence always` also of one
 * that passed. The first run costs nothing extra and its verdict stands,
 * whatever this one does. What can be recorded is decided here and never by the goal's files: a tool that this program knows
 * how to make record, against something that runs on this computer.
 */

export type EvidenceRunner = "playwright" | "black-box-qa";
interface RecordableCheck {
  runner: EvidenceRunner;
  /** Up to and with the subcommand (`playwright test`, `qa.js run`). */
  command: string[];
  /** What comes after it. */
  args: string[];
}

/** A path inside of a folder that no symlink leads out of. */
function inside(folder: string, relPath: string, what: string): string {
  const check = resolveConfinedRepoPath(folder, relPath, what);
  if (!check.ok) throw new Error(check.error);
  return check.absPath;
}

const nameOf = (word: string | undefined): string => (word ?? "").split(/[\\/]/).at(-1)!.replace(/\.(?:exe|cmd)$/i, "");
/** Programs that only start another one (excluding package-script launchers like `bun run` / `yarn run`), and the words between the two. */
const LAUNCHERS: Record<string, RegExp> = {
  npx: /^(?:--no-install|--yes|-y|--)$/,
  bunx: /^(?:--bun|--)$/,
  bun: /^(?:x|--bun)$/,
  npm: /^(?:exec|--)$/,
  pnpm: /^(?:exec|dlx|--)$/,
  yarn: /^(?:exec)$/,
  node: /^$/,
};

const isBareName = (program: string, name: string): boolean => !program.includes("/") && nameOf(program) === name;

const RECORDING_SWITCHES = ["--record-video", "--record-trace", "--retain-on-pass"];
/**
 * Rejects plan-supplied recording flags (`--record-video`, `--record-trace`, `--retain-on-pass`, Playwright `--trace` != `off`) so
 * `verification_plan.yaml` cannot self-authorize video/trace capture in Pass 1 or baseline probes.
 */
export function findPlanRecordingFlag(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // Do NOT stop at `--`: `qa-cli.ts` (`parseQaArgs`) ignores `--` and keeps parsing recording flags after it.
    if (arg === "--") continue;
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (RECORDING_SWITCHES.includes(flag)) {
      if (eq !== -1) {
        const parsed = parseStrictBooleanFlag(flag.slice(2), arg.slice(eq + 1));
        if (!parsed.ok || parsed.value) return arg;
      } else {
        const next = argv[i + 1];
        if (next && /^(?:true|false|1|0|yes|no)$/i.test(next.trim())) {
          const parsed = parseStrictBooleanFlag(flag.slice(2), next);
          if (!parsed.ok || parsed.value) return `${arg} ${next}`;
          i++;
        } else {
          return arg;
        }
      }
      continue;
    }
    if (flag === "--trace") {
      const val = eq !== -1 ? arg.slice(eq + 1) : argv[i + 1];
      if (!val || val.trim().toLowerCase() !== "off") return eq !== -1 ? arg : `${arg}${val ? ` ${val}` : ""}`;
      if (eq === -1) i++;
    }
  }
  return null;
}

/** Null for every command that is not surely one of the trusted tools that can record. Rejects project-controlled scripts and package-script launchers. */
export function recordableCheck(argv: string[]): RecordableCheck | null {
  let at = 0;
  const launcher = nameOf(argv[0]);
  const between = Object.hasOwn(LAUNCHERS, launcher) ? LAUNCHERS[launcher] : null;
  if (between) for (at = 1; at < argv.length && between.test(argv[at]); ) at++;
  const program = (argv[at] ?? "").replaceAll("\\", "/");
  const found = (runner: EvidenceRunner, words: number): RecordableCheck => ({ runner, command: argv.slice(0, at + words), args: argv.slice(at + words) });
  const isPlaywright =
    isBareName(program, "playwright") ||
    /(?:^|\/)node_modules\/(?:\.bin\/playwright(?:\.(?:cmd|exe))?|(?:@playwright\/test|playwright)\/cli\.js)$/.test(program);
  if (isPlaywright && argv[at + 1] === "test") return found("playwright", 2);
  const isQa =
    isBareName(program, "black-box-qa") ||
    /(?:^|\/)(?:node_modules\/\.bin\/black-box-qa(?:\.(?:cmd|exe))?|skills\/standalone\/black-box-qa\/scripts\/qa\.[jt]s|src\/qa-cli\.ts)$/.test(program);
  if (isQa && argv[at + 1] === "run") return found("black-box-qa", 2);
  const isSdd = isBareName(program, "sdd") || /(?:^|\/)(?:node_modules\/\.bin\/sdd(?:\.(?:cmd|exe))?|src\/cli\.ts)$/.test(program);
  if (isSdd && argv[at + 1] === "qa" && argv[at + 2] === "run") return found("black-box-qa", 3);
  return null;
}

const isLoopback = (hostname: string): boolean => hostname === "localhost" || hostname === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
/** Every address in a text. One that cannot be read is null. */
const hostsIn = (text: string): Array<string | null> =>
  [...substitutePort(text, 80).matchAll(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi)].map(([url]) => {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return null;
    }
  });

/** Checks every occurrence of a QA boolean flag using QA's own strict parser. Returns true if any occurrence enables it or fails to parse. */
function hasBooleanFlagEnabledOrInvalid(args: string[], flagName: string): boolean {
  const full = `--${flagName}`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") continue;
    if (arg === full) {
      const next = args[i + 1];
      if (next && /^(?:true|false|1|0|yes|no)$/i.test(next.trim())) {
        const parsed = parseStrictBooleanFlag(flagName, next);
        if (!parsed.ok || parsed.value) return true;
        i++;
      } else {
        return true;
      }
    } else if (arg.startsWith(`${full}=`)) {
      const parsed = parseStrictBooleanFlag(flagName, arg.slice(full.length + 1));
      if (!parsed.ok || parsed.value) return true;
    }
  }
  return false;
}

/**
 * Whether a check is about something that runs on this computer and is gone afterwards: the plan starts it (`service_harness`),
 * or it names a loopback address. Validates the effective trimmed subprocess environment and QA's boolean flag syntax.
 */
export function isDisposableTarget(binding: Pick<VerificationBinding, "argv" | "env_values" | "allow_env" | "service_harness">, env: Record<string, string | undefined> = process.env): boolean {
  const { argv = [], env_values: values = {}, allow_env: allowed = [], service_harness: harness } = binding;
  // Mirror `buildAllowlistedVerificationEnv` trimming so `allow_env: [" BASE_URL "]` cannot hide a remote URL
  const trimmedAllowedValues = allowed.map((raw) => {
    const key = raw.trim();
    return key ? (env[key] ?? "") : "";
  });
  const hosts = [...argv, ...Object.values(values), ...trimmedAllowedValues].flatMap(hostsIn);
  if (hosts.some((host) => host === null || !isLoopback(host))) return false;
  const envFlag = (flagValue(argv, "--env") ?? "").trim().toLowerCase();
  if (envFlag === "staging" || envFlag === "production") return false;
  if (hasBooleanFlagEnabledOrInvalid(argv, "allow-non-local")) return false;
  return harness !== undefined || hosts.length > 0;
}

function flagValue(args: string[], ...names: string[]): string | undefined {
  const at = args.findLastIndex((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)));
  if (at === -1) return undefined;
  return args[at].includes("=") ? args[at].slice(args[at].indexOf("=") + 1) : args[at + 1];
}
/** Without these flags and their values. */
function withoutFlags(args: string[], ...names: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (names.includes(args[i])) i++;
    else if (!names.some((name) => args[i].startsWith(`${name}=`))) kept.push(args[i]);
  }
  return kept;
}

// --- How each tool is made to record -----------------------------------------------------------------------------------

const CONFIG_NAMES = ["ts", "js", "mts", "mjs", "cts", "cjs"].map((ext) => `playwright.config.${ext}`);

/**
 * The project's own settings with recording switched on. It lies next to them, in the throwaway checkout, because Playwright
 * reads every path in them from the folder of the file.
 */
function writeRecordingConfig(cwd: string, asked: string | undefined, outputDir: string, hasPassed: boolean, seenAs?: string): string {
  const at = inside(cwd, asked ?? ".", "playwright --config");
  const isFolder = fs.statSync(at).isDirectory();
  const folder = isFolder ? at : path.dirname(at);
  const own = isFolder ? CONFIG_NAMES.find((name) => fs.existsSync(path.join(folder, name))) : path.basename(at);
  const ext = own ? path.extname(own) : ".ts"; // The one that Playwright reads in every kind of project
  const isCommonJs = ext === ".cjs" || ext === ".cts";
  const from = JSON.stringify(`./${own}`);
  const file = path.join(folder, `sdd-record-${crypto.randomBytes(4).toString("hex")}.config${ext}`);
  const body = [
    own ? (isCommonJs ? `const loaded = require(${from});` : `import * as loaded from ${from};`) : "const loaded = {};",
    "const first = loaded.default ?? loaded;",
    "const own = first.default ?? first;",
    // Without a trace: it has the headers of every request in it
    `const recorded = (part) => ({ ...part, retries: 0, use: { ...part.use, video: "${hasPassed ? "on" : "retain-on-failure"}", trace: "off" } });`,
    `const settings = { ...recorded(own), outputDir: ${JSON.stringify(seenAs ?? outputDir)} };`,
    "if (own.projects) settings.projects = own.projects.map(({ outputDir, ...project }) => recorded(project));",
    isCommonJs ? "module.exports = settings;" : "export default settings;",
  ].join("\n");
  fs.writeFileSync(file, `${body}\n`, { flag: "wx" });
  return file;
}

/** The command that records, and the folder where it leaves that (plus confinement root for post-run revalidation). */
function recordingRun(
  { runner, command, args }: RecordableCheck,
  cwd: string,
  pendingDir: string,
  hasPassed: boolean,
  recordingsSeenAs?: string,
): { argv: string[]; outputDir: string; confineBase: string; confineRel: string } {
  if (runner === "playwright") {
    const outputDir = path.join(pendingDir, "out"); // Playwright empties it first
    const config = writeRecordingConfig(cwd, flagValue(args, "--config", "-c"), outputDir, hasPassed, recordingsSeenAs && path.posix.join(recordingsSeenAs, "out"));
    return {
      argv: [...command, `--config=${config}`, `--output=${outputDir}`, "--retries=0", ...withoutFlags(args, "--config", "-c", "--output", "--retries", "--trace")],
      outputDir,
      confineBase: pendingDir,
      confineRel: "out",
    };
  }
  // Never synthesize `--env=local` when Pass 1 omitted it or set a non-disposable env (which could newly authorize `--allow-mutations` or override staging/prod config!)
  const explicitEnv = flagValue(args, "--env")?.trim().toLowerCase();
  if (explicitEnv !== "local" && explicitEnv !== "disposable") {
    throw new Error("black-box-qa recording requires explicit '--env local' or '--env disposable' in the binding (will not synthesize environment authorization)");
  }
  // It writes only inside of the project that it checks, which is in the throwaway checkout
  const root = inside(cwd, flagValue(args, "--root") ?? ".", "qa --root");
  const out = `.sdd-evidence-${crypto.randomBytes(4).toString("hex")}`;
  const own = withoutFlags(args, "--out").filter((arg) => !/^--(?:record-(?:video|trace)|retain-on-pass)(?:=|$)/.test(arg));
  return {
    argv: [...command, ...own, "--record-video=true", ...(hasPassed ? ["--retain-on-pass=true"] : []), `--out=${out}`],
    outputDir: path.join(root, out, "evidence"),
    confineBase: root,
    confineRel: path.join(out, "evidence"),
  };
}

interface Found {
  file: string;
  kind: "video" | "replay";
}
const MAX_FOUND_ENTRIES = 5_000;

/** The first video that fits, or else the first replay (text only, and redacted) of the QA runner. Symlinks are refused at every level. */
function findRecording(confineBase: string, confineRel: string, runner: EvidenceRunner, maxBytes: number): Found | null {
  const outputDir = inside(confineBase, confineRel, "recording outputDir");
  const rootStat = fs.lstatSync(outputDir, { throwIfNoEntry: false });
  if (!rootStat) return null;
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink recording output root: ${outputDir}`);
  }
  const files: string[] = [];
  const folders = [outputDir];
  for (let seen = 0; folders.length > 0 && seen < MAX_FOUND_ENTRIES; ) {
    const folder = folders.shift()!;
    const entries = fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      seen++;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) folders.push(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  const fits = (file: string): boolean => {
    const stat = fs.lstatSync(file);
    return !stat.isSymbolicLink() && stat.isFile() && stat.size > 0 && stat.size <= maxBytes;
  };
  const video = files.find((file) => file.endsWith(".webm") && fits(file));
  if (video) return { file: video, kind: "video" };
  const replay = runner === "black-box-qa" ? files.find((file) => path.basename(file) === "replay.html" && fits(file)) : undefined;
  return replay ? { file: replay, kind: "replay" } : null;
}

// --- One recording ----------------------------------------------------------------------------------------------------

/** Said only when the recorded run ended in another way than the first one, whose verdict stands. */
interface Disagreement {
  pass2Disagreed?: true;
  recordedRunStatus?: "failed_on_replay" | "passed_on_replay";
}
/** For the `details` of the proof. It never changes the verdict. */
export type CapturedEvidence =
  | ({
      captured: true;
      recordingId: string;
      clusterFingerprint: string;
      runner: EvidenceRunner;
      kind: Found["kind"];
      artifactPath: string;
      bytes: number;
      sha256: string;
      /** Whether the check failed again while it was recorded. */
      failedAgain: boolean;
      disclaimer: string;
    } & Disagreement)
  | ({ captured: false; clusterFingerprint: string; reason: string } & Disagreement);

export interface CaptureOptions {
  store: GoalStore;
  runId: string;
  goalId: string;
  groupId: string | null;
  mode: Exclude<RecordEvidenceMode, "off">;
  binding: VerificationBinding;
  /** Of the failure, or `passCaptureId`. */
  clusterFingerprint: string;
  /** What the first run said. `FAIL` when left out. */
  verdict?: "PASS" | "FAIL";
  /** The checkout where the check has run. It is thrown away afterwards. */
  cwd: string;
  /** Runs a command as the check itself was run, with its service and its environment. It may write to `pendingDir`. */
  run: (argv: string[], timeoutMs: number, pendingDir: string) => Promise<AllowlistedArgvRunResult>;
  /** What `pendingDir` is called where the command runs, when that is a container. */
  recordingsSeenAs?: string;
  timeoutMs?: number;
  limits?: { maxVideosPerRun?: number; maxTotalBytes?: number; maxVideoBytes?: number; maxPassVideosPerRun?: number; maxPassBytes?: number };
  isProcessAlive?: (pid: number, processStartTime: string | null) => boolean;
}

/** Longer than most checks take, and short enough for a check that hangs. */
const CAPTURE_TIMEOUT_MS = 120_000;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Runs the check once more and keeps what it records, also of a check that passed when `verdict` says so. Whatever goes wrong is a reason and no error: the verdict is there already. */
export async function captureFailureEvidence(opts: CaptureOptions): Promise<CapturedEvidence> {
  const { store, runId, clusterFingerprint, binding } = opts;
  const hasPassed = opts.verdict === "PASS";
  let disagreement: Disagreement = {};
  const refused = (reason: string): CapturedEvidence => ({ captured: false, clusterFingerprint, reason, ...disagreement });
  const check = recordableCheck(binding.argv ?? []);
  if (!check) return refused("unsupported_runner");
  if (!isDisposableTarget(binding)) return refused("target_not_local");

  const reportRoot = store.stateDir;
  let recordingId: string | null = null;
  let pendingDir: string | null = null;
  let movedTo: string | null = null;
  try {
    const evidenceRoot = ensureSelfGitignoredEvidenceDir(reportRoot);
    reconcileStaleRecordings({ store, evidenceRootAbs: evidenceRoot, isProcessAlive: opts.isProcessAlive });
    const maxBytes = opts.limits?.maxVideoBytes ?? MAX_VIDEO_BYTES;
    if (hasPassed) {
      // Somebody deleted or changed the file, so there is no recording any more
      for (const row of store.listEvidenceRecordings({ runId, status: "promoted" })) {
        if (row.clusterFingerprint === clusterFingerprint && !finishedArtifact(evidenceRoot, row)) store.giveUpLostRecording(row.recordingId);
      }
    }
    // Reservation-specific staging scope so concurrent reconcilers / retries can NEVER collide on a shared pending directory!
    const plannedId = crypto.randomUUID();
    const scopeId = `${clusterFingerprint}-${plannedId.slice(0, 8)}`;
    const planned = scopedPendingDirPath(reportRoot, runId, scopeId);
    const reserved = store.reserveEvidenceRecording({
      recordingId: plannedId,
      runId, goalId: opts.goalId, groupId: opts.groupId, clusterFingerprint, mode: opts.mode, pendingDir: planned, reserveBytes: maxBytes,
      maxVideosPerRun: opts.limits?.maxVideosPerRun ?? MAX_VIDEOS_PER_RUN, maxTotalBytes: opts.limits?.maxTotalBytes ?? MAX_RUN_EVIDENCE_BYTES,
      ...(hasPassed ? { passLimits: { maxVideos: opts.limits?.maxPassVideosPerRun ?? MAX_PASS_VIDEOS_PER_RUN, maxBytes: opts.limits?.maxPassBytes ?? MAX_PASS_EVIDENCE_BYTES } } : {}),
    });
    if (!reserved.allowed) return refused(reserved.reason);
    recordingId = reserved.recordingId;
    pendingDir = createScopedPendingDir(reportRoot, runId, scopeId);

    const { argv, confineBase, confineRel } = recordingRun(check, opts.cwd, pendingDir, hasPassed, opts.recordingsSeenAs);
    const result = await opts.run(argv, Math.min(opts.timeoutMs ?? CAPTURE_TIMEOUT_MS, CAPTURE_TIMEOUT_MS), pendingDir);
    if (result.ok !== hasPassed) disagreement = { pass2Disagreed: true, recordedRunStatus: result.ok ? "passed_on_replay" : "failed_on_replay" };
    const found = findRecording(confineBase, confineRel, check.runner, maxBytes);
    if (!found) return refused(result.ok && !hasPassed ? "passed_when_recorded" : "nothing_recorded");

    const bytes = readRegularFileBounded(found.file, maxBytes);
    const sha256 = sha256Of(bytes);
    // A file of our own, so that nobody has another name for it, and in one step to where it stays
    const finished = path.join(pendingDir, "finished");
    fs.writeFileSync(finished, bytes, { flag: "wx", mode: 0o600 });
    const folder = inside(evidenceRoot, path.basename(path.dirname(pendingDir)), "evidence run folder");
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const privacyPath = inside(evidenceRoot, path.join(path.basename(folder), "PRIVACY.txt"), "evidence privacy notice");
    const privacyStat = fs.lstatSync(privacyPath, { throwIfNoEntry: false });
    if (privacyStat?.isSymbolicLink()) throw new Error(`Refusing symlink at ${privacyPath}`);
    const privacyTmp = path.join(pendingDir, "PRIVACY.txt");
    fs.writeFileSync(privacyTmp, `${EVIDENCE_PRIVACY_DISCLAIMER}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(privacyTmp, privacyPath);
    const name = `${clusterFingerprint.replace(/[^\w.-]/g, "-")}-${recordingId.slice(0, 8)}${found.kind === "video" ? ".webm" : ".html"}`;
    const artifactPath = inside(evidenceRoot, path.join(path.basename(folder), name), "evidence file");
    const artifact = { recordingId, artifactPath, artifactBytes: bytes.length, sha256 };
    store.noteEvidenceArtifact(artifact);
    fs.renameSync(finished, artifactPath);
    movedTo = artifactPath;
    store.promoteEvidenceRecording(artifact);
    return {
      captured: true, recordingId, clusterFingerprint, runner: check.runner, kind: found.kind, artifactPath, bytes: bytes.length, sha256, failedAgain: !result.ok, disclaimer: EVIDENCE_PRIVACY_DISCLAIMER, ...disagreement,
    };
  } catch (err) {
    if (movedTo) fs.rmSync(movedTo, { force: true }); // Nothing in the database would say what it is
    if (err instanceof ContainerNotRemovedError) {
      // Quarantine both the reservation row and the pending directory until container termination is confirmed.
      if (recordingId) {
        try {
          store.quarantineEvidenceRecording(recordingId);
        } catch {
          // Leave row as-is; never drop pendingDir
        }
      }
      pendingDir = null;
      recordingId = null;
      throw err;
    }
    return refused(`capture_failed: ${messageOf(err).slice(0, 300)}`);
  } finally {
    try {
      if (pendingDir) removeScopedPendingDir(reportRoot, pendingDir);
      if (recordingId) store.failEvidenceRecording({ recordingId, status: "failed" }); // Does nothing to one that is promoted or quarantined
    } catch {
      // The next recording settles it
    }
  }
}
