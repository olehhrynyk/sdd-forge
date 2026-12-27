import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createScopedPendingDir, ensureSelfGitignoredEvidenceDir, EVIDENCE_PRIVACY_DISCLAIMER, removeScopedPendingDir, scopedPendingDirPath } from "../qa-evidence.ts";
import { resolveConfinedRepoPath } from "../qa-findings.ts";
import type { AllowlistedArgvRunResult } from "../tools-runner.ts";
import { MAX_RUN_EVIDENCE_BYTES, MAX_VIDEO_BYTES, MAX_VIDEOS_PER_RUN, reconcileStaleRecordings, sha256Of } from "./evidence-quota.ts";
import { substitutePort } from "./service-harness.ts";
import type { GoalStore } from "./store.ts";
import type { RecordEvidenceMode, VerificationBinding } from "./types.ts";

/**
 * The second run of a browser check that failed, only to record it. The first run costs nothing extra and its verdict stands,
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
/** Programs that only start another one, and the words between the two. */
const LAUNCHERS: Record<string, RegExp> = {
  npx: /^(?:--no-install|--yes|-y|--)$/,
  bunx: /^(?:--bun|--)$/,
  bun: /^(?:x|run|--bun)$/,
  npm: /^(?:exec|--)$/,
  pnpm: /^(?:exec|dlx|--)$/,
  yarn: /^(?:run|exec)$/,
  node: /^$/,
};

/** Null for every command that is not surely one of the tools that can record. A script with `playwright` in its arguments is not one. */
export function recordableCheck(argv: string[]): RecordableCheck | null {
  let at = 0;
  const launcher = nameOf(argv[0]);
  const between = Object.hasOwn(LAUNCHERS, launcher) ? LAUNCHERS[launcher] : null;
  if (between) for (at = 1; at < argv.length && between.test(argv[at]); ) at++;
  const program = (argv[at] ?? "").replaceAll("\\", "/");
  const found = (runner: EvidenceRunner, words: number): RecordableCheck => ({ runner, command: argv.slice(0, at + words), args: argv.slice(at + words) });
  if ((nameOf(program) === "playwright" || /(?:^|\/)node_modules\/(?:@playwright\/test|playwright)\/cli\.js$/.test(program)) && argv[at + 1] === "test") return found("playwright", 2);
  const isQa = nameOf(program) === "black-box-qa" || /(?:^|\/)black-box-qa\/scripts\/qa\.[jt]s$/.test(program) || /(?:^|\/)src\/qa-cli\.ts$/.test(program);
  if (isQa && argv[at + 1] === "run") return found("black-box-qa", 2);
  if ((nameOf(program) === "sdd" || /(?:^|\/)src\/cli\.ts$/.test(program)) && argv[at + 1] === "qa" && argv[at + 2] === "run") return found("black-box-qa", 3);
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

/**
 * Whether a check is about something that runs on this computer and is gone afterwards: the plan starts it (`service_harness`),
 * or it names a loopback address. An address of any other computer, in the command or in what it gets from the environment,
 * says no: the picture could have data of real people.
 */
export function isDisposableTarget(binding: Pick<VerificationBinding, "argv" | "env_values" | "allow_env" | "service_harness">, env: Record<string, string | undefined> = process.env): boolean {
  const { argv = [], env_values: values = {}, allow_env: allowed = [], service_harness: harness } = binding;
  const hosts = [...argv, ...Object.values(values), ...allowed.map((name) => env[name] ?? "")].flatMap(hostsIn);
  if (hosts.some((host) => host === null || !isLoopback(host))) return false;
  if (/^(?:staging|production)$/i.test(flagValue(argv, "--env") ?? "") || argv.some((arg) => /^--allow-non-local(?:$|=(?:true|1|yes)$)/i.test(arg))) return false;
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
function writeRecordingConfig(cwd: string, asked: string | undefined, outputDir: string): string {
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
    'const recorded = (part) => ({ ...part, retries: 0, use: { ...part.use, video: "retain-on-failure", trace: "off" } });',
    `const settings = { ...recorded(own), outputDir: ${JSON.stringify(outputDir)} };`,
    "if (own.projects) settings.projects = own.projects.map(({ outputDir, ...project }) => recorded(project));",
    isCommonJs ? "module.exports = settings;" : "export default settings;",
  ].join("\n");
  fs.writeFileSync(file, `${body}\n`, { flag: "wx" });
  return file;
}

/** The command that records, and the folder where it leaves that. */
function recordingRun({ runner, command, args }: RecordableCheck, cwd: string, pendingDir: string): { argv: string[]; outputDir: string } {
  if (runner === "playwright") {
    const outputDir = path.join(pendingDir, "out"); // Playwright empties it first
    const config = writeRecordingConfig(cwd, flagValue(args, "--config", "-c"), outputDir);
    return { argv: [...command, `--config=${config}`, `--output=${outputDir}`, "--retries=0", ...withoutFlags(args, "--config", "-c", "--output", "--retries", "--trace")], outputDir };
  }
  // It writes only inside of the project that it checks, which is in the throwaway checkout
  const root = inside(cwd, flagValue(args, "--root") ?? ".", "qa --root");
  const out = `.sdd-evidence-${crypto.randomBytes(4).toString("hex")}`;
  const own = withoutFlags(args, "--out", "--env").filter((arg) => !/^--record-(?:video|trace)(?:=|$)/.test(arg));
  return { argv: [...command, ...own, "--record-video=true", `--env=${flagValue(args, "--env") ?? "local"}`, `--out=${out}`], outputDir: path.join(root, out, "evidence") };
}

interface Found {
  file: string;
  kind: "video" | "replay";
}
const MAX_FOUND_ENTRIES = 5_000;

/** The first video that fits, or else the first replay (text only, and redacted) of the QA runner. Links are not followed. */
function findRecording(outputDir: string, runner: EvidenceRunner, maxBytes: number): Found | null {
  const files: string[] = [];
  const folders = [outputDir];
  for (let seen = 0; folders.length > 0 && seen < MAX_FOUND_ENTRIES; ) {
    const folder = folders.shift()!;
    const entries = fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)) : [];
    for (const entry of entries) {
      seen++;
      if (entry.isDirectory()) folders.push(path.join(folder, entry.name));
      else if (entry.isFile()) files.push(path.join(folder, entry.name));
    }
  }
  const fits = (file: string): boolean => {
    const { size } = fs.lstatSync(file);
    return size > 0 && size <= maxBytes;
  };
  const video = files.find((file) => file.endsWith(".webm") && fits(file));
  if (video) return { file: video, kind: "video" };
  const replay = runner === "black-box-qa" ? files.find((file) => path.basename(file) === "replay.html" && fits(file)) : undefined;
  return replay ? { file: replay, kind: "replay" } : null;
}

// --- One recording ----------------------------------------------------------------------------------------------------

/** For the `details` of the proof. It never changes the verdict. */
export type CapturedEvidence =
  | {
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
    }
  | { captured: false; clusterFingerprint: string; reason: string };

export interface CaptureOptions {
  store: GoalStore;
  runId: string;
  goalId: string;
  groupId: string | null;
  mode: Exclude<RecordEvidenceMode, "off">;
  binding: VerificationBinding;
  clusterFingerprint: string;
  /** The checkout where the check has failed. It is thrown away afterwards. */
  cwd: string;
  /** Runs a command as the check itself was run, with its service and its environment. */
  run: (argv: string[], timeoutMs: number) => Promise<AllowlistedArgvRunResult>;
  timeoutMs?: number;
  limits?: { maxVideosPerRun?: number; maxTotalBytes?: number; maxVideoBytes?: number };
  isProcessAlive?: (pid: number, processStartTime: string | null) => boolean;
}

/** Longer than most checks take, and short enough for a check that hangs. */
const CAPTURE_TIMEOUT_MS = 120_000;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Runs the check once more and keeps what it records. Whatever goes wrong is a reason and no error: the verdict is there already. */
export async function captureFailureEvidence(opts: CaptureOptions): Promise<CapturedEvidence> {
  const { store, runId, clusterFingerprint, binding } = opts;
  const refused = (reason: string): CapturedEvidence => ({ captured: false, clusterFingerprint, reason });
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
    const planned = scopedPendingDirPath(reportRoot, runId, clusterFingerprint);
    const reserved = store.reserveEvidenceRecording({
      runId, goalId: opts.goalId, groupId: opts.groupId, clusterFingerprint, mode: opts.mode, pendingDir: planned, reserveBytes: maxBytes,
      maxVideosPerRun: opts.limits?.maxVideosPerRun ?? MAX_VIDEOS_PER_RUN, maxTotalBytes: opts.limits?.maxTotalBytes ?? MAX_RUN_EVIDENCE_BYTES,
    });
    if (!reserved.allowed) return refused(reserved.reason);
    recordingId = reserved.recordingId;
    pendingDir = createScopedPendingDir(reportRoot, runId, clusterFingerprint);

    const { argv, outputDir } = recordingRun(check, opts.cwd, pendingDir);
    const result = await opts.run(argv, Math.min(opts.timeoutMs ?? CAPTURE_TIMEOUT_MS, CAPTURE_TIMEOUT_MS));
    const found = findRecording(outputDir, check.runner, maxBytes);
    if (!found) return refused(result.ok ? "passed_when_recorded" : "nothing_recorded");

    const bytes = fs.readFileSync(found.file);
    const sha256 = sha256Of(bytes);
    // A file of our own, so that nobody has another name for it, and in one step to where it stays
    const finished = path.join(pendingDir, "finished");
    fs.writeFileSync(finished, bytes, { flag: "wx", mode: 0o600 });
    const folder = inside(evidenceRoot, path.basename(path.dirname(pendingDir)), "evidence run folder");
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(folder, "PRIVACY.txt"), `${EVIDENCE_PRIVACY_DISCLAIMER}\n`);
    const name = `${clusterFingerprint}-${recordingId.slice(0, 8)}${found.kind === "video" ? ".webm" : ".html"}`;
    const artifactPath = inside(evidenceRoot, path.join(path.basename(folder), name), "evidence file");
    const artifact = { recordingId, artifactPath, artifactBytes: bytes.length, sha256 };
    store.noteEvidenceArtifact(artifact);
    fs.renameSync(finished, artifactPath);
    movedTo = artifactPath;
    store.promoteEvidenceRecording(artifact);
    return {
      captured: true, recordingId, clusterFingerprint, runner: check.runner, kind: found.kind, artifactPath, bytes: bytes.length, sha256, failedAgain: !result.ok, disclaimer: EVIDENCE_PRIVACY_DISCLAIMER,
    };
  } catch (err) {
    if (movedTo) fs.rmSync(movedTo, { force: true }); // Nothing in the database would say what it is
    return refused(`capture_failed: ${messageOf(err).slice(0, 300)}`);
  } finally {
    try {
      if (pendingDir) removeScopedPendingDir(reportRoot, pendingDir);
      if (recordingId) store.failEvidenceRecording({ recordingId, status: "failed" }); // Does nothing to one that is promoted
    } catch {
      // The next recording settles it
    }
  }
}
