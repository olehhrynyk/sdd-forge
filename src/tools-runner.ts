import fs from "node:fs";
import path from "node:path";
import { canResumeTests, listTestFiles, runBunTestsWithCheckpoint, selectAffectedTestsForRepo } from "./affected-tests.ts";
import { redactSecrets } from "./redact.ts";
import { type CapturedRun, emptySummaryText, judgeRun, runCaptured, startToolRun, type ToolRunCounts } from "./run-evidence.ts";
import { type ContainedExecutionContext, type ContainedService, type ContainerImage, runContainedCommand } from "./sandbox/contained.ts";
import { refuseResolverEnvValues, validateContainedEnv, validateHostEnvAllowlist } from "./sandbox/credentials.ts";
import { ContainerNotRemovedError, SandboxUnavailableError } from "./sandbox/runner.ts";
import { readRegularFileBounded, stageContainerWorkspace } from "./sandbox/workspace-stage.ts";

export interface ToolsCapabilityEntry {
  kind: string;
  description?: string;
  stages?: string[];
  command?: string;
  /**
   * `test_runner`: a quicker command for the checks between two steps of the work. `{files}` stands for the changed files
   * (one argument each, or with commas when it is part of an argument) and `{base}` for the commit to compare with.
   */
  affected_command?: string;
  read_only?: boolean;
  required?: boolean;
  /** Files and folders it writes that git ignores, and that `sdd pipeline` keeps on the run's branch all the same. */
  outputs?: string[];
}

export interface ToolsManifest {
  version?: string;
  capabilities?: Record<string, ToolsCapabilityEntry>;
}

export interface AffectedRun {
  /** Relative to the project. Without any, everything runs. */
  changedFiles: string[];
  baseSha?: string;
  noE2e?: boolean;
}

export interface ToolCapabilityRunResult {
  ran: boolean;
  ok: boolean;
  exitCode: number;
  /** What ran. For a part of the tests it says how many instead of naming them. */
  command: string;
  /** Only what the changed files affect was checked, so a pass says nothing about the rest. */
  narrowed?: boolean;
  durationMs: number;
  outputTail: string;
  missingBinary: boolean;
  timedOut: boolean;
  skippedReason?: string;
  /** Of the receipt in `tool-runs.jsonl`. Null when nothing could be written. */
  receiptId?: string | null;
  /** All that it printed, without secrets, up to a limit. */
  logPath?: string | null;
  /** `test_runner` only: a known runner ended well, but ran no test or does not say so. Then `ok` is false. */
  summaryMissing?: boolean;
  parsedCounts?: ToolRunCounts;
}

/**
 * Shell-aware command tokenizer supporting single quotes, double quotes, and backslash escapes.
 * Avoids invoking `/bin/sh -c` for simple commands while preserving quoted arguments cleanly.
 */
export function parseCommandArgs(command: string): string[] {
  const args: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaping = false;
  let tokenStarted = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaping) {
      cur += ch;
      escaping = false;
      tokenStarted = true;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaping = true;
      tokenStarted = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      tokenStarted = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      tokenStarted = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (tokenStarted) {
        args.push(cur);
        cur = "";
        tokenStarted = false;
      }
      continue;
    }
    cur += ch;
    tokenStarted = true;
  }
  if (tokenStarted) args.push(cur);
  return args;
}

function hasUnquotedShellOperators(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaping = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaping) {
      escaping = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaping = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && "|&;<>`$()".includes(ch)) {
      return true;
    }
  }
  return false;
}

export function loadToolsManifest(rootDir: string): ToolsManifest | null {
  const full = path.join(path.resolve(rootDir), ".sdd/tools.yaml");
  if (!fs.lstatSync(full, { throwIfNoEntry: false })?.isFile()) return null;
  try {
    return parseToolsManifest(readRegularFileBounded(full, 256 * 1024).toString("utf8"));
  } catch {
    return null;
  }
}

export function parseToolsManifest(yaml: string): ToolsManifest | null {
  try {
    return (Bun.YAML.parse(yaml) as ToolsManifest) ?? null;
  } catch {
    return null;
  }
}

/** The command of a capability in `.sdd/tools.yaml`, or why it does not run in this stage. */
export function findToolCommand(rootDir: string, capabilityId: string, stage?: string, manifest = loadToolsManifest(rootDir)): { command: string; skippedReason?: string } {
  if (!manifest) return { command: "", skippedReason: ".sdd/tools.yaml is missing or cannot be read" };
  const cap = manifest.capabilities?.[capabilityId];
  if (!cap) return { command: "", skippedReason: `'${capabilityId}' is missing in .sdd/tools.yaml` };
  if (cap.kind !== "cli" && cap.kind !== "script") return { command: "", skippedReason: `'${capabilityId}' in .sdd/tools.yaml is of kind '${cap.kind}', not a command` };
  const command = (cap.command ?? "").trim();
  if (parseCommandArgs(command).length === 0) return { command, skippedReason: `'${capabilityId}' has no command in .sdd/tools.yaml` };
  if (stage && cap.stages?.length && !cap.stages.includes(stage)) return { command, skippedReason: `'${capabilityId}' in .sdd/tools.yaml does not run in the stage '${stage}'` };
  return { command };
}

/** Flags of `bun test` whose value is the next argument. After any other flag, an argument without a dash is a test file. */
const BUN_TEST_VALUE_FLAGS = new Set([
  "--timeout", "--rerun-each", "--retry", "--seed", "--max-concurrency", "--parallel-delay", "-t", "--test-name-pattern", "--reporter", "--reporter-outfile", "--path-ignore-patterns", "--preload", "-r",
]);
/** With these, some of the tests mean something else than they do among all of them: another folder, another share, or too little coverage. */
const BUN_TEST_WHOLE_FLAGS = /^--(cwd|coverage|shard|changed)(=|$)/;

/** `bun test` without test files, which can be told to run only some. */
function runsAllBunTests(rootDir: string, argv: string[]): boolean {
  if (argv[0] !== "bun" || argv[1] !== "test") return false;
  for (let i = 2; i < argv.length; i++) {
    if (!argv[i].startsWith("-") || argv[i] === "--" || BUN_TEST_WHOLE_FLAGS.test(argv[i])) return false;
    if (BUN_TEST_VALUE_FLAGS.has(argv[i])) i++;
  }
  const bunfig = path.join(rootDir, "bunfig.toml");
  const bunfigStat = fs.lstatSync(bunfig, { throwIfNoEntry: false });
  if (!bunfigStat) return true;
  if (!bunfigStat.isFile()) return false;
  try {
    return !/^\s*coverage/m.test(readRegularFileBounded(bunfig, 256 * 1024).toString("utf8"));
  } catch {
    return false;
  }
}

/** `--max-concurrency` limits the tests inside a worker, and `--parallel` alone starts a worker for every core. */
function limitBunTest(argv: string[], max: number): string[] {
  const parallel = argv.some((arg) => /^--parallel(=|$)/.test(arg));
  if (argv[0] !== "bun" || argv[1] !== "test" || !parallel || argv.includes("--")) return argv;
  const limited = argv.map((arg) => (arg === "--parallel" ? `--parallel=${max}` : arg));
  return limited.some((arg) => /^--max-concurrency(=|$)/.test(arg)) ? limited : [...limited, `--max-concurrency=${max}`];
}

interface Invocation {
  argv: string[];
  command: string;
  narrowed?: boolean;
  /** `bun test` for these files, whose results can be remembered one by one. */
  resumable?: { flags: string[]; testFiles: string[] };
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The `affected_command` with its placeholders filled in, or null when something for them is missing. */
function fillAffectedCommand(template: string, affected: AffectedRun): Invocation | null {
  const { baseSha } = affected;
  if (template.includes("{base}") && !baseSha) return null;
  // A file name must not be taken for a flag
  const files = affected.changedFiles.map((file) => (file.startsWith("-") ? `./${file}` : file));
  const command = `${template.replaceAll("{base}", baseSha ?? "")} (${plural(files.length, "changed file")})`;
  if (!hasUnquotedShellOperators(template)) {
    const argv = parseCommandArgs(template).flatMap((arg) =>
      arg === "{files}" ? files : [arg.replaceAll("{base}", () => baseSha ?? "").replaceAll("{files}", () => files.join(","))],
    );
    return { argv, command, narrowed: true };
  }
  // The shell gets the files as "$@" and the commit as "$0", so nothing in a file name is ever read as a command
  if (process.platform === "win32") return template.includes("{files}") || template.includes("{base}") ? null : { argv: ["cmd", "/c", template], command, narrowed: true };
  const script = template.replaceAll("{base}", () => '"$0"').replaceAll("{files}", () => '"$@"');
  return { argv: ["sh", "-c", script, baseSha ?? "sh", ...files], command, narrowed: true };
}

/** What to start for a capability: all of it, or, when it can be told, only what the changed files affect. */
function invocationOf(rootDir: string, capabilityId: string, command: string, opts: { affected?: AffectedRun; maxConcurrency?: number; resumeCheckpoint?: boolean; manifest: ToolsManifest | null }): Invocation {
  const limit = (argv: string[]): string[] => (opts.maxConcurrency === undefined ? argv : limitBunTest(argv, opts.maxConcurrency));
  const { affected } = opts;
  if (affected && affected.changedFiles.length > 0) {
    const template = opts.manifest?.capabilities?.[capabilityId]?.affected_command?.trim();
    const filled = template ? fillAffectedCommand(template, affected) : null;
    if (filled) return { ...filled, argv: limit(filled.argv) };
  }
  if (hasUnquotedShellOperators(command)) return { argv: process.platform === "win32" ? ["cmd", "/c", command] : ["sh", "-c", command], command };

  const configured = parseCommandArgs(command);
  const argv = limit(configured);
  const shown = argv === configured ? command : argv.join(" ");
  const runsAll = runsAllBunTests(rootDir, configured);
  const resumable = (listFiles: () => string[]) => {
    if (!opts.resumeCheckpoint || !runsAll || !canResumeTests(rootDir, argv.slice(2))) return undefined;
    const testFiles = listFiles();
    return testFiles.length > 0 ? { flags: argv.slice(2), testFiles } : undefined;
  };
  if (affected && affected.changedFiles.length > 0 && runsAll) {
    const { tests, fallbackFull, totalTests } = selectAffectedTestsForRepo(rootDir, affected);
    // No test at all can also mean that the way to it cannot be seen, so then everything runs
    if (!fallbackFull && tests.length > 0 && tests.length < totalTests) {
      return { argv: [...argv, ...tests], command: `${shown} (${tests.length} of ${plural(totalTests, "test file")}, affected by ${plural(affected.changedFiles.length, "changed file")})`, narrowed: true, resumable: resumable(() => tests) };
    }
  }
  return { argv, command: shown, resumable: resumable(() => listTestFiles(rootDir)) };
}

/**
 * Executes a declared CLI/script capability from `.sdd/tools.yaml` (e.g. `test_runner`) with
 * proper quoted-argument parsing, bounded timeout termination, and ENOENT/exit-127 classification (IMP-005).
 */
export async function runToolCapability(
  rootDir: string,
  capabilityId: string,
  opts?: {
    stage?: string;
    timeoutMs?: number;
    /** Left out: the environment of this program. */
    env?: Record<string, string>;
    /** Runs only what these changes affect, when that can be told. `narrowed` in the result says whether it was. */
    affected?: AffectedRun;
    /** How many tests may run at once. The command gets it as `SDD_TEST_CONCURRENCY`, and `bun test --parallel` as flags. */
    maxConcurrency?: number;
    /**
     * For `bun test`, between two repairs: runs first what failed last time, and leaves out test files that passed with
     * exactly the files they use now. Never for a last check, which has to run everything. Any other command runs as always.
     */
    resumeCheckpoint?: boolean;
    /** With `resumeCheckpoint`: runs everything, and only remembers the results for the next time. */
    noCache?: boolean;
    /** Goes into the receipt. */
    goalId?: string;
    /**
     * Runs it in a container without a network, on a copy of `rootDir`, and never here. What `worktree_setup` and the other
     * commands made is taken over from the copy; what tests left is not. No result is remembered (`resumeCheckpoint`), because
     * it would be one of another place. The command gets none of `env`.
     */
    contained?: ContainedExecutionContext | null;
    /** With `contained`: `rootDir` is in this folder, which is thrown away, so the container gets it as it is. */
    scratchTop?: string;
    /** Instead of the `.sdd/tools.yaml` in `rootDir`, when a change must not choose the command that checks it. */
    manifest?: ToolsManifest | null;
    /** The project whose state folder gets the receipt, when `rootDir` is only a copy of it. */
    stateRootDir?: string;
  },
): Promise<ToolCapabilityRunResult> {
  const resolvedRoot = path.resolve(rootDir);
  const contained = opts?.contained;
  const manifest = opts?.manifest === undefined ? loadToolsManifest(resolvedRoot) : opts.manifest;
  const configured = findToolCommand(resolvedRoot, capabilityId, opts?.stage, manifest);
  if (configured.skippedReason) {
    return { ran: false, ok: true, exitCode: 0, command: configured.command, durationMs: 0, outputTail: "", missingBinary: false, timedOut: false, skippedReason: configured.skippedReason };
  }

  const timeoutMs = Math.max(500, opts?.timeoutMs ?? 180_000);
  const maxConcurrency = Number(opts?.maxConcurrency) >= 1 ? Math.floor(Number(opts?.maxConcurrency)) : undefined;
  const { argv, command, narrowed, resumable } = invocationOf(resolvedRoot, capabilityId, configured.command, { affected: opts?.affected, maxConcurrency, resumeCheckpoint: opts?.resumeCheckpoint && !contained, manifest });
  const inheritedEnv = opts?.env ?? process.env; // explicit, so that a PATH changed at runtime (`sdd` itself) is honoured
  const env = maxConcurrency === undefined ? inheritedEnv : { ...inheritedEnv, SDD_TEST_CONCURRENCY: String(maxConcurrency) };

  const start = performance.now();
  const evidence = startToolRun(opts?.stateRootDir ?? resolvedRoot, { kind: capabilityId, command, goalId: opts?.goalId });
  const kept = { receiptId: evidence.receiptId, logPath: evidence.logPath };
  try {
    if (resumable) {
      const run = await runBunTestsWithCheckpoint(resolvedRoot, resumable.testFiles, { extraArgs: resumable.flags, env: env as Record<string, string>, timeoutMs, noCache: opts?.noCache, evidence });
      const left = run.skipped.length > 0 ? `${plural(run.skipped.length, "test file")} not run again: passed before with the same files.\n` : "";
      const tail = run.output.trim().slice(-1500);
      return {
        ran: true, ok: run.ok, exitCode: run.exitCode, command, narrowed, durationMs: Math.round(performance.now() - start),
        outputTail: `${run.timedOut ? `Timed out after ${timeoutMs}ms\n` : ""}${run.summaryMissing ? `${emptySummaryText(kept.logPath)}\n` : ""}${run.ok ? left : ""}${tail}`.trim(), missingBinary: false, timedOut: run.timedOut,
        ...kept, summaryMissing: run.summaryMissing, parsedCounts: run.counts,
      };
    }
    const run = contained
      ? await runOnCopy(contained, resolvedRoot, argv, {
          timeoutMs, onOutput: evidence.write, scratchTop: opts?.scratchTop, takesOver: capabilityId !== "test_runner",
          ownEnv: maxConcurrency === undefined ? {} : { SDD_TEST_CONCURRENCY: String(maxConcurrency) },
        })
      : await runCaptured(argv, { cwd: resolvedRoot, env, timeoutMs, onOutput: evidence.write });
    const { outcome, isEmpty } = judgeRun(command, run, { isTest: capabilityId === "test_runner", timeoutMs });
    evidence.finish(outcome);
    const { exitCode, timedOut } = run;
    const tail = `${run.stdout}\n${run.stderr}`.trim().slice(-1500);
    const notice = timedOut ? `Timed out after ${timeoutMs}ms` : isEmpty ? emptySummaryText(kept.logPath) : "";
    return {
      ran: true,
      ok: exitCode === 0 && !timedOut && !isEmpty,
      exitCode,
      command,
      narrowed,
      durationMs: Math.round(performance.now() - start),
      outputTail: notice ? `${notice}\n${tail}`.trim() : tail,
      missingBinary: !timedOut && (exitCode === 127 || COMMAND_NOT_FOUND.test(run.stderr)),
      timedOut,
      ...kept,
      ...(capabilityId === "test_runner" ? { summaryMissing: isEmpty, parsedCounts: outcome.counts } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isAboutContainer(err)) {
      evidence.finish({ status: "crashed", exitCode: null, summary: msg });
      throw err;
    }
    const missingBinary = MISSING_BINARY.test(msg);
    evidence.write(msg);
    evidence.finish({ status: missingBinary ? "missing_binary" : "crashed", exitCode: 127, summary: msg });
    return { ran: true, ok: false, exitCode: 127, command, narrowed, durationMs: Math.round(performance.now() - start), outputTail: msg.slice(-1500), missingBinary, timedOut: false, ...kept };
  } finally {
    evidence.finish({ status: "crashed", exitCode: null }); // Without effect when it has a result
  }
}

/** Says nothing about the command, so it is no result of it: the engine or the image is not there, or a container did not end. */
const isAboutContainer = (err: unknown): boolean => err instanceof SandboxUnavailableError || err instanceof ContainerNotRemovedError;

/** Runs a command of `.sdd/tools.yaml` in a container, on a copy of the project. */
async function runOnCopy(
  contained: ContainedExecutionContext,
  projectDir: string,
  argv: string[],
  o: { timeoutMs: number; onOutput: (text: string, from: "stdout" | "stderr") => void; ownEnv: Record<string, string>; scratchTop?: string; takesOver: boolean },
): Promise<CapturedRun> {
  const { scratchTop, takesOver, ...command } = o;
  if (scratchTop) return runContainedCommand(contained, { ...command, argv, mountDir: scratchTop, cwd: projectDir });
  const stage = stageContainerWorkspace({ workDir: projectDir, requireCompleteGit: Boolean(contained.remote) });
  try {
    const run = await runContainedCommand(contained, { ...command, argv, mountDir: stage.workDir });
    if (takesOver && run.exitCode === 0 && !run.timedOut) stage.syncBack();
    return run;
  } catch (err) {
    if (err instanceof ContainerNotRemovedError) stage.quarantine(err.message);
    throw err;
  } finally {
    stage.cleanup();
  }
}

/** Of `Bun.spawn`, and of a shell. */
const MISSING_BINARY = /ENOENT|not found|No such file|Executable not found/i;
const COMMAND_NOT_FOUND = /command not found|not recognized as an internal or external command|ENOENT/i;

export interface AllowlistedArgvRunResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  missingBinary: boolean;
  envKeysUsed: string[];
  receiptId?: string | null;
  logPath?: string | null;
}

const BASE_ALLOWLISTED_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "USER"];

/**
 * Builds a strictly allowlisted environment (no ambient API keys, tokens, or `.env` secrets)
 * for independent verification runs.
 */
export function buildAllowlistedVerificationEnv(opts?: {
  allowEnv?: string[];
  envValues?: Record<string, string>;
  sourceEnv?: Record<string, string | undefined>;
}): { env: Record<string, string>; keysUsed: string[] } {
  const source = opts?.sourceEnv ?? process.env;
  const env: Record<string, string> = {};
  const allowed = new Set([...BASE_ALLOWLISTED_ENV_KEYS, ...(opts?.allowEnv ?? []).map((k) => k.trim()).filter(Boolean)]);
  for (const key of allowed) {
    const val = source[key];
    if (typeof val === "string") env[key] = val;
  }
  for (const [k, v] of Object.entries(opts?.envValues ?? {})) {
    env[k] = v;
  }
  return { env, keysUsed: Object.keys(env).sort() };
}

/** Where `runArgvAllowlisted` runs a command instead of on this computer. */
export interface ContainedTarget {
  context: ContainedExecutionContext;
  /** Has `cwd` in it, and is thrown away afterwards. */
  mountDir: string;
  image?: ContainerImage;
  extraMounts?: Array<{ hostPath: string; containerPath: string; readOnly?: boolean }>;
  /** Next to this service, in its container. */
  service?: ContainedService;
  /** What this program adds. `allowEnv` and `envValues` are what the project wants, and are looked at strictly. */
  ownEnv?: Record<string, string>;
  where: string;
}

/** What a project's plan asks for, without `PATH` and the like of this computer, which mean nothing in a container. */
export function declaredEnv(
  opts: { allowEnv?: string[]; envValues?: Record<string, string>; sourceEnv?: Record<string, string | undefined>; hostAllowEnv?: readonly string[] },
  where: string,
): Record<string, string> {
  const names = (opts.allowEnv ?? []).map((name) => name.trim()).filter(Boolean);
  validateHostEnvAllowlist(names, opts.hostAllowEnv, where);
  validateContainedEnv([], opts.envValues ?? {}, where);
  const source = opts.sourceEnv ?? process.env;
  const resolved = { ...Object.fromEntries(names.flatMap((name) => (source[name] === undefined ? [] : [[name, source[name]]]))), ...opts.envValues };
  refuseResolverEnvValues(resolved, where, source);
  return resolved;
}

/**
 * Executes an explicit argv command directly (without a shell so piped exit codes can never mask failures)
 * using a strictly allowlisted environment. Of stdout and stderr the beginning and the end come back, 64 KiB of each.
 */
export async function runArgvAllowlisted(
  cwd: string,
  argv: string[],
  opts?: {
    allowEnv?: string[];
    envValues?: Record<string, string>;
    timeoutMs?: number;
    sourceEnv?: Record<string, string | undefined>;
    /** The project whose state folder gets a receipt and the output. Without it nothing is kept. */
    rootDir?: string;
    /** With `rootDir`: false keeps nothing all the same. */
    recordEvidence?: boolean;
    /** Goes into the receipt. */
    goalId?: string;
    /** Runs it in a container without a network, and never here. */
    contained?: ContainedTarget | null;
  },
): Promise<AllowlistedArgvRunResult> {
  const resolvedCwd = path.resolve(cwd);
  if (argv.length === 0) {
    return {
      ok: false,
      exitCode: 127,
      stdout: "",
      stderr: "Verification command argv is empty.",
      durationMs: 0,
      timedOut: false,
      missingBinary: true,
      envKeysUsed: [],
    };
  }
  const target = opts?.contained;
  const { env, keysUsed } = target
    ? ((env: Record<string, string>) => ({ env, keysUsed: Object.keys(env).sort() }))(declaredEnv({ ...(opts ?? {}), hostAllowEnv: target.context.policy.allowHostEnv }, target.where))
    : buildAllowlistedVerificationEnv(opts);
  const timeoutMs = Math.max(500, opts?.timeoutMs ?? 180_000);
  const start = performance.now();
  // Redact sensitive argv values BEFORE shell-quoting so spaces inside `--password=correct horse battery staple` never escape redaction!
  const SENSITIVE_ARG_FLAG = /^--?[\w-]*(?:token(?!s\b|iz)|secret|passw(?:or)?d|passwd|passphrase|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|cookie)[\w-]*$/i;
  const SENSITIVE_ARG_EQ = /^(--?[\w-]*(?:token(?!s\b|iz)|secret|passw(?:or)?d|passwd|passphrase|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|cookie)[\w-]*=)(.+)$/i;
  let redactNext = false;
  const command = argv
    .map((raw) => {
      let safe = raw;
      if (redactNext) {
        redactNext = false;
        safe = "[REDACTED:secret-field]";
      } else if (SENSITIVE_ARG_EQ.test(raw)) {
        safe = raw.replace(SENSITIVE_ARG_EQ, "$1[REDACTED:secret-field]");
      } else {
        if (SENSITIVE_ARG_FLAG.test(raw)) redactNext = true;
        safe = redactSecrets(raw);
      }
      return /^[\w.:@%+=/,-]+$/.test(safe) ? safe : `'${safe.replaceAll("'", `'\\''`)}'`;
    })
    .join(" ");
  const evidence = opts?.rootDir && opts.recordEvidence !== false ? startToolRun(opts.rootDir, { kind: "verification", command, cwd: resolvedCwd, goalId: opts.goalId }) : null;
  const kept = evidence ? { receiptId: evidence.receiptId, logPath: evidence.logPath } : {};
  try {
    const inContainer = target && { argv, env: { values: env, where: target.where }, ownEnv: target.ownEnv, timeoutMs, onOutput: evidence?.write };
    const run = !inContainer
      ? await runCaptured(argv, { cwd: resolvedCwd, env, timeoutMs, killAfterMs: 300, onOutput: evidence?.write })
      : target.service
        ? await target.service.run(inContainer)
        : await runContainedCommand(target.context, { ...inContainer, mountDir: target.mountDir, cwd: resolvedCwd, image: target.image, extraMounts: target.extraMounts });
    evidence?.finish(judgeRun(command, run, { isTest: false, timeoutMs }).outcome);
    const { exitCode, timedOut, stdout, stderr } = run;
    return {
      ok: !timedOut && exitCode === 0, exitCode, stdout, stderr, durationMs: Math.round(performance.now() - start), timedOut,
      missingBinary: !timedOut && (exitCode === 127 || COMMAND_NOT_FOUND.test(stderr)), envKeysUsed: keysUsed, ...kept,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isAboutContainer(err)) {
      evidence?.finish({ status: "crashed", exitCode: null, summary: msg });
      throw err;
    }
    const missingBinary = MISSING_BINARY.test(msg);
    evidence?.write(msg);
    evidence?.finish({ status: missingBinary ? "missing_binary" : "crashed", exitCode: 127, summary: msg });
    return { ok: false, exitCode: 127, stdout: "", stderr: msg, durationMs: Math.round(performance.now() - start), timedOut: false, missingBinary, envKeysUsed: keysUsed, ...kept };
  } finally {
    evidence?.finish({ status: "crashed", exitCode: null });
  }
}
