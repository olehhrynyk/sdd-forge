import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveWorktreesDir } from "../../factory/concurrency.ts";
import { exactOutput, WITHOUT_HOOKS } from "../../factory/leftovers.ts";
import { notInstalled, RunError } from "../../factory/problems.ts";
import { foldProtectedPath } from "../../factory/scope-guard.ts";
import { runCommand } from "../../run-command.ts";
import { canonicalJson, resolveConfinedNoSymlink, sha256Text } from "../spec.ts";
import type { GoalGroupSpec, PinnedCheckerBlob } from "../types.ts";
import { type ArtifactEngineRunResult, artifactByteLimit, saveGroupArtifact } from "./artifacts.ts";
import type { FactoryEngineRunOptions } from "./factory.ts";

// --- The environment --------------------------------------------------------------------------------------------------

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;
/** What a name that ends in `_URL`, `_USER` and the like is about when its value gives access to something. */
const SERVICE = "DATABASE|DB|REDIS|MONGO(?:DB)?|POSTGRES(?:QL)?|PG|MYSQL|MARIADB|AMQP|RABBITMQ|KAFKA|SMTP|MAIL|SENTRY|ELASTIC|CLICKHOUSE|SNOWFLAKE|DATADOG|STRIPE|TWILIO|SLACK|DISCORD|WEBHOOK|REGISTRY|NPM|YARN|PNPM|PYPI|CARGO|DOCKER|KUBE|SSH|TLS|SSL|CERT|KEY|DSN|CONNECTION_?STRING|NETRC|VAULT|KMS|SIGNING";
const SECRET_ENV_RES = [
  /SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH|COOKIE|BEARER|^AWS_|^GITHUB_|^GH_|^GITLAB_|^OPENAI_|^ANTHROPIC_|^GEMINI_|^GOOGLE_API/i,
  // With words in between, as in `REDIS_CACHE_URL`
  new RegExp(`(?:${SERVICE})(?:_[A-Z0-9]+)*_(?:URL|URI|DSN|PASS|PWD|USER|CRED|KEY|CERT|AUTH|COOKIE|SESSION|TOKEN|SECRET)`, "i"),
  /CONNECTION_?STRING|(?:^|_)DSN$/i,
  /^(?:DATABASE_URL|REDIS_URL|MONGO_URL|MONGODB_URI|POSTGRES_URL|POSTGRESQL_URL|MYSQL_URL|AMQP_URL|PGPASSWORD|PGPASSFILE|NETRC|SSH_AUTH_SOCK|DOCKER_CONFIG|KUBECONFIG|NPM_TOKEN)$/i,
];
/** These decide which program runs, what it loads before its own code, where it finds its settings, or which repository git works on. */
const EXECUTION_ENV_RE = new RegExp(`^(?:${[
  "PATH|LD_.*|DYLD_.*|BASH_ENV|ENV|ZDOTDIR|FPATH|CDPATH|IFS|HOME|SHELL|TMPDIR|TEMP|TMP|XDG_.*",
  "NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|BUN_.*|NPM_CONFIG_.*|YARN_.*|PNPM_.*",
  "PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|RUBYOPT|RUBYLIB|GEM_HOME|GEM_PATH|PERL5OPT|PERL5LIB",
  "JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|GOPROXY|GOENV|GOPATH|RUSTC_WRAPPER|CARGO_HOME|CARGO_TARGET_DIR",
  "SSL_CERT_FILE|SSL_CERT_DIR|CURL_HOME|GIT_.*",
].join("|")})$`, "i");

/** Throws for a variable that could hand a secret to the command or change what it runs. */
export function validateCodeNodeEnv(allowEnv: string[] = [], envValues: Record<string, string> = {}): void {
  const refuse = (message: string): never => {
    throw new RunError("settings", message);
  };
  for (const name of [...allowEnv, ...Object.keys(envValues)]) {
    if (!ENV_NAME_RE.test(name)) refuse(`'${name}' is not a name for an environment variable.`);
    if (SECRET_ENV_RES.some((re) => re.test(name))) refuse(`The environment variable '${name}' may hold a secret, so a code-node cannot have it.`);
    if (EXECUTION_ENV_RE.test(name)) refuse(`The environment variable '${name}' changes what is executed, so a code-node cannot set it.`);
  }
  for (const [name, value] of Object.entries(envValues)) {
    if (typeof value !== "string" || value.includes("\0")) refuse(`The value of the environment variable '${name}' must be a text.`);
  }
}

/** Null for a variable that is allowed and not set, which is something else than an empty one. */
function resolveCodeNodeEnv(allowEnv: string[] = [], envValues: Record<string, string> = {}, env: NodeJS.ProcessEnv = process.env): Record<string, string | null> {
  validateCodeNodeEnv(allowEnv, envValues);
  return { ...Object.fromEntries(allowEnv.map((name) => [name, env[name] ?? null])), ...envValues };
}

const digestOfEnv = (resolved: Record<string, string | null>): string => sha256Text(canonicalJson(resolved));

/** Digest of the values, not of the names only: another value of an allowed variable can give another result. */
export const computeCodeNodeEnvDigest = (allowEnv?: string[], envValues?: Record<string, string>, env?: NodeJS.ProcessEnv): string =>
  digestOfEnv(resolveCodeNodeEnv(allowEnv, envValues, env));

/** Digest of everything a code-node works with. An artifact with another one must not be used again. */
export const codeNodeInputIdentity = (baseTreeSha: string, envDigest: string, groupHash: string): string => sha256Text(baseTreeSha + envDigest + groupHash);

/** Whether a part of the path has one of these names, in any spelling that a file system takes for the same. */
export const hasPathSegment = (relPath: string, names: string[]): boolean => foldProtectedPath(relPath).split("/").some((part) => names.includes(part));

// --- A copy of a commit that no path leads back from ------------------------------------------------------------------

function parentGit(cwd: string, ...args: string[]): string {
  const result = runCommand(["git", ...WITHOUT_HOOKS, ...args], { cwd });
  if (result.exitCode !== 0) throw new RunError("environment", `git ${args[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

/** The commit a branch of the parent repository is at. Look again after the work: nothing in the copy may have moved it. */
export function watchParentBranch(workDir: string, branch: string | undefined): { moved: () => string | null } {
  const tip = () => (branch ? parentGit(workDir, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`) : "");
  const before = tip();
  return {
    moved: () => {
      if (!branch) return null;
      let now: string;
      try {
        now = tip();
      } catch {
        return `The branch '${branch}' is gone. It was at ${before.slice(0, 8)}.`;
      }
      return now === before ? null : `The branch '${branch}' moved from ${before.slice(0, 8)} to ${now.slice(0, 8)} meanwhile.`;
    },
  };
}

export interface StandaloneScratch {
  /** The top of the copy. It has a `.git` of its own, without a remote. */
  top: string;
  /** The project's folder in it. Another one than `top` when several products share a repository. */
  cwd: string;
  /** Next to the copy, so temporary files are no change of it. */
  tmpDir: string;
  baseSha: string;
  baseTreeSha: string;
  /** The commit of the copy with the restored files. */
  postRestoreHead: string;
  /** What changed in the copy since then, or null. */
  mutation: () => string | null;
}

/** Without the settings of the person (signing, hooks, filters) and without variables that name another repository. */
function scratchGitEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
  return { ...own, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", ...extra };
}

/** `git archive` leaves out what the project marks as `export-ignore`. A command has to see the whole commit. */
function addLeftOutFiles(repoTop: string, baseSha: string, top: string): void {
  for (const entry of exactOutput(repoTop, ["ls-tree", "-r", "-z", baseSha]).toString("utf8").split("\0").filter(Boolean)) {
    const [, mode, type, blob, file] = /^(\d+) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(entry) ?? [];
    if (type !== "blob" || fs.lstatSync(path.join(top, file), { throwIfNoEntry: false })) continue;
    const dest = resolveConfinedNoSymlink(top, file, "file of the base commit");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (mode === "120000") fs.symlinkSync(exactOutput(repoTop, ["cat-file", "blob", blob]).toString("utf8"), dest);
    else fs.writeFileSync(dest, exactOutput(repoTop, ["cat-file", "--filters", `${baseSha}:${file}`]), { mode: mode === "100755" ? 0o755 : 0o644 });
  }
}

function restorePinnedFiles(repoDir: string, cwd: string, pinned: PinnedCheckerBlob[]): void {
  for (const { path: file, blob_sha } of pinned) {
    if (hasPathSegment(file, [".git"])) throw new RunError("check-failed", `The pinned file '${file}' is inside a .git folder.`);
    const dest = resolveConfinedNoSymlink(cwd, file, "code_node.pinned_files");
    const blob = runCommand(["git", "cat-file", "blob", blob_sha], { cwd: repoDir });
    if (blob.exitCode !== 0) throw new RunError("environment", `Cannot restore the pinned file '${file}' (${blob_sha}): ${blob.stderr.toString().trim()}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, blob.stdout);
  }
}

/** Settings and ignore rules in `.git`, with which a command could hide its own changes from `git status`. */
function gitRulesOf(gitDir: string): string {
  const info = path.join(gitDir, "info");
  const files = ["config", "config.worktree", ...(fs.existsSync(info) ? fs.readdirSync(info).sort().map((name) => `info/${name}`) : [])];
  return canonicalJson(files.map((name) => [name, fs.statSync(path.join(gitDir, name), { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(path.join(gitDir, name), "base64") : null]));
}

function removeScratch(root: string): void {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // Some tools make their folders read-only, and then nothing in them can be deleted
    runCommand(["chmod", "-R", "u+rwX", root]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Runs `work` in a throwaway copy of `baseSha`. Not a worktree: that shares branches, settings and stash with the parent
 * repository. The copy is a repository of its own that does not know the parent, and it is deleted however `work` ends.
 */
export async function withStandaloneScratch<T>(
  opts: { workDir: string; baseSha: string; label: string; pinnedFiles?: PinnedCheckerBlob[] },
  work: (scratch: StandaloneScratch) => Promise<T>,
): Promise<T> {
  const { workDir } = opts;
  const root = path.join(fs.realpathSync(resolveWorktreesDir()), `${opts.label.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 80)}-${crypto.randomBytes(4).toString("hex")}`);
  const top = path.join(root, "checkout");
  const tmpDir = path.join(root, "tmp");
  try {
    for (const dir of [top, tmpDir]) fs.mkdirSync(dir, { recursive: true });
    const baseSha = parentGit(workDir, "rev-parse", "--verify", `${opts.baseSha}^{commit}`);
    const baseTreeSha = parentGit(workDir, "rev-parse", "--verify", `${baseSha}^{tree}`);
    const repoTop = fs.realpathSync(parentGit(workDir, "rev-parse", "--show-toplevel"));

    // Through a file and not a pipe, so that neither a lost end nor an error of the first program goes unnoticed
    const archive = path.join(root, "base.tar");
    parentGit(repoTop, "archive", "--format=tar", `--output=${archive}`, baseSha);
    const untar = runCommand(["tar", "-xf", archive, "-C", top]);
    if (untar.exitCode !== 0) throw new RunError("environment", `tar failed: ${untar.stderr.toString().trim()}`);
    fs.rmSync(archive);
    addLeftOutFiles(repoTop, baseSha, top);

    const subdir = path.relative(repoTop, fs.realpathSync(workDir));
    const cwd = subdir ? resolveConfinedNoSymlink(top, subdir, "project folder") : top;
    fs.mkdirSync(cwd, { recursive: true });
    restorePinnedFiles(workDir, cwd, opts.pinnedFiles ?? []);

    const gitDir = path.join(top, ".git");
    const scratchGit = (args: string[], env?: Record<string, string>): string => {
      const result = runCommand(["git", ...WITHOUT_HOOKS, `--git-dir=${gitDir}`, `--work-tree=${top}`, ...args], { cwd: top, env: scratchGitEnv(env) });
      if (result.exitCode !== 0) throw new RunError("environment", `git ${args[0]} failed in the scratch copy: ${result.stderr.toString().trim()}`);
      return result.stdout.toString().trim();
    };
    const init = runCommand(["git", "init", "-q", "--template=", "-b", "scratch", top], { cwd: root, env: scratchGitEnv() });
    if (init.exitCode !== 0) throw new RunError("environment", `git init failed in the scratch copy: ${init.stderr.toString().trim()}`);
    // Without `maintenance.auto`: git tidies up in the background after a commit, and that writes to `.git/info` as if the command had done it
    for (const [key, value] of [["user.name", "sdd"], ["user.email", "sdd@local"], ["maintenance.auto", "false"], ["gc.auto", "0"]]) scratchGit(["config", key, value]);
    scratchGit(["add", "-A", "-f"]); // Also files that the project tracks although it ignores them
    scratchGit(["commit", "-q", "-m", "code-node-snapshot", "--allow-empty"]);
    const postRestoreHead = scratchGit(["rev-parse", "HEAD"]);
    const rules = gitRulesOf(gitDir);
    /** Also what git ignores. With an index of our own: the one in the copy can say that a changed file is to be taken as unchanged. */
    const statusNow = (): string => {
      const index = { GIT_INDEX_FILE: path.join(root, "check.index") };
      scratchGit(["read-tree", postRestoreHead], index);
      return scratchGit(["status", "--porcelain", "--untracked-files=all", "--ignored=traditional"], index);
    };
    const statusBefore = statusNow();

    const mutation = (): string | null => {
      try {
        if (!fs.lstatSync(gitDir).isDirectory() || gitRulesOf(gitDir) !== rules) return "its git settings were changed";
        const head = scratchGit(["rev-parse", "HEAD"]);
        if (head !== postRestoreHead) return `HEAD moved from ${postRestoreHead.slice(0, 8)} to ${head.slice(0, 8)}`;
        const status = statusNow();
        return status === statusBefore ? null : `git status --porcelain --ignored:\n${status.slice(0, 500)}`;
      } catch (err) {
        return `it cannot be checked any more: ${err instanceof Error ? err.message : String(err)}`;
      }
    };
    return await work({ top, cwd, tmpDir, baseSha, baseTreeSha, postRestoreHead, mutation });
  } finally {
    removeScratch(root);
  }
}

// --- The command ------------------------------------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_CODE_NODE_TIMEOUT_MS = 300_000;
const TERM_GRACE_MS = 500;
const GROUP_END_MS = 1_000;
const DRAIN_MS = 1_000;
const STDERR_TAIL_BYTES = 4_096;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** False when nobody is left in the process group. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // On macOS, for those that wait to be collected
  }
}

/** Reads a stream to its end. False when it broke off. */
function collect(stream: ReadableStream<Uint8Array>, onData: (chunk: Uint8Array) => void): { ended: Promise<boolean>; cancel: () => void } {
  const reader = stream.getReader();
  const ended = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      onData(value);
    }
  })().catch(() => false);
  return { ended, cancel: () => void reader.cancel().catch(() => {}) };
}

interface CommandRun {
  exitCode: number;
  stdout: string;
  stderrTail: string;
  timedOut: boolean;
  aborted: boolean;
  /** Stopped, because it wrote more than allowed. */
  tooLong: boolean;
  /** Something that left the process group still had the output open, so it may not be complete. */
  incomplete: boolean;
}

/** Runs the command without a shell, in a process group of its own, and ends everything that it started before it returns. */
async function runGroup(argv: string[], o: { cwd: string; env: Record<string, string>; timeoutMs: number; maxBytes: number; signal?: AbortSignal; onSpawn?: (pid: number) => void }): Promise<CommandRun> {
  const proc = Bun.spawn(argv, { cwd: o.cwd, env: o.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  let ending: "timeout" | "abort" | "too-long" | null = null;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const end = (why: NonNullable<typeof ending>) => {
    if (ending) return;
    ending = why;
    signalGroup(proc.pid, "SIGTERM");
    escalation = setTimeout(() => signalGroup(proc.pid, "SIGKILL"), TERM_GRACE_MS);
  };
  const onAbort = () => end("abort");
  // Ctrl-C reaches only the group of the terminal, and it ends this program without the `finally` below
  const onSignal = (signal: NodeJS.Signals) => {
    signalGroup(proc.pid, "SIGKILL");
    for (const name of STOP_SIGNALS) process.off(name, onSignal);
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  const timer = setTimeout(() => end("timeout"), o.timeoutMs);
  const out: Uint8Array[] = [];
  let outBytes = 0;
  let errTail = Buffer.alloc(0);
  const stdout = collect(proc.stdout, (chunk) => {
    outBytes += chunk.length;
    if (outBytes <= o.maxBytes) out.push(chunk);
    else end("too-long");
  });
  const stderr = collect(proc.stderr, (chunk) => {
    errTail = Buffer.concat([errTail, chunk]).subarray(-STDERR_TAIL_BYTES);
  });
  try {
    for (const name of STOP_SIGNALS) process.on(name, onSignal);
    o.signal?.addEventListener("abort", onAbort, { once: true });
    if (o.signal?.aborted) onAbort();
    o.onSpawn?.(proc.pid);
    const exitCode = await proc.exited;
    clearTimeout(timer);
    // What it left running could still write into the copy after it was looked at
    const deadline = performance.now() + GROUP_END_MS;
    while (signalGroup(proc.pid, "SIGKILL") && performance.now() < deadline) await Bun.sleep(10);
    const drained = await Promise.race([Promise.all([stdout.ended, stderr.ended]).then(([complete]) => complete), Bun.sleep(DRAIN_MS).then(() => false)]);
    return {
      exitCode, stdout: Buffer.concat(out).toString("utf8"), stderrTail: errTail.toString("utf8").trim(),
      timedOut: ending === "timeout", aborted: ending === "abort", tooLong: outBytes > o.maxBytes, incomplete: !drained,
    };
  } finally {
    clearTimeout(timer);
    clearTimeout(escalation);
    // Once it has ended, its number may already belong to somebody else
    if (proc.exitCode === null && proc.signalCode === null) signalGroup(proc.pid, "SIGKILL");
    stdout.cancel();
    stderr.cancel();
    for (const name of STOP_SIGNALS) process.off(name, onSignal);
    o.signal?.removeEventListener("abort", onAbort);
  }
}

// --- The engine -------------------------------------------------------------------------------------------------------

export interface CodeNodeEngineOptions extends Pick<FactoryEngineRunOptions, "workDir" | "goalRunId" | "expectedBranch" | "planRevision" | "store" | "governor" | "maxParallel" | "signal" | "onEvent"> {
  group: GoalGroupSpec;
  groupHash: string;
  /** The commit that the command looks at. */
  baseSha: string;
}

/**
 * Runs the command of a `code-node` group on a copy of `baseSha` and keeps what it prints as the group's artifact. No agent
 * takes part, and nothing is committed: a command that changes the copy fails, even though the copy is thrown away, because
 * its author expected something to come of it. Throws `run-interrupted` when the goal is stopped.
 */
export async function runManagedCodeNodeGroup(opts: CodeNodeEngineOptions): Promise<ArtifactEngineRunResult> {
  const { group, groupHash, store, goalRunId: runId, planRevision, workDir } = opts;
  const node = group.code_node;
  if (group.engine !== "code-node" || !node) throw new RunError("settings", `Group '${group.id}' has no 'code_node' to run.`);
  const resolvedEnv = resolveCodeNodeEnv(node.allow_env, node.env_values);
  const totals = () => ({ repairsUsed: 0, spentUsd: store.totalCommittedSpendUsd(runId) });
  const blocked = (reason: string, problemCode: ArtifactEngineRunResult["problemCode"] = "check-failed"): ArtifactEngineRunResult =>
    ({ status: "BLOCKED", problemCode, reason: `Code node '${group.id}': ${reason}`, ...totals() });
  const stopWhenAborted = () => {
    if (opts.signal?.aborted) throw new RunError("run-interrupted", `The goal was stopped while the code node '${group.id}' was running.`);
  };

  try {
    stopWhenAborted();
    opts.governor.assertDiskHeadroom(workDir);
    const parent = watchParentBranch(workDir, opts.expectedBranch);
    return await withStandaloneScratch({ workDir, baseSha: opts.baseSha, label: `code-node-${runId}-${group.id}`, pinnedFiles: node.pinned_files }, async (scratch) => {
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        HOME: scratch.cwd,
        TMPDIR: scratch.tmpDir,
        // Caches of the runtime itself are not something that the command changed
        XDG_CACHE_HOME: path.join(scratch.tmpDir, "cache"),
        PYTHONDONTWRITEBYTECODE: "1",
        NO_COLOR: "1",
        CI: "1",
        ...Object.fromEntries(Object.entries(resolvedEnv).filter((entry): entry is [string, string] => entry[1] !== null)),
      };
      const timeoutMs = Math.min(node.timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_CODE_NODE_TIMEOUT_MS);
      const maxBytes = artifactByteLimit(node.max_output_bytes);
      opts.onEvent?.(`Running code node '${group.id}': ${JSON.stringify(node.argv)}`);
      const run = await opts.governor.withHeavySlot(
        { targetDir: workDir, owner: `code-node:${group.id}`, runId, groupId: group.id, maxParallel: opts.maxParallel, signal: opts.signal },
        (lease) => runGroup(node.argv, { cwd: scratch.cwd, env, timeoutMs, maxBytes, signal: opts.signal, onSpawn: (pid) => lease.attachWorker?.(pid) }),
      );
      if (run.aborted) stopWhenAborted();

      const moved = parent.moved();
      if (moved) return blocked(moved);
      const mutation = scratch.mutation();
      if (mutation) return blocked(`a code node is read-only, but the command changed its checkout: ${mutation}`);
      const said = run.stderrTail ? `\n${run.stderrTail}` : "";
      // The list of problems has one code for "worked for too long"
      if (run.timedOut) return blocked(`the command was stopped after ${timeoutMs} ms.${said}`, "agent-timeout");
      if (run.tooLong) return blocked(`the command printed more than ${maxBytes} bytes.`);
      if (run.exitCode !== 0) return blocked(`the command ended with exit code ${run.exitCode}.${said}`);
      if (run.incomplete) return blocked("something that the command started kept its output open, so the output may not be complete.");

      const inputIdentitySha = codeNodeInputIdentity(scratch.baseTreeSha, digestOfEnv(resolvedEnv), groupHash);
      const { baseSha, baseTreeSha } = scratch;
      const saved = saveGroupArtifact({
        stateDir: store.stateDir, runId, planRevision, groupId: group.id, engine: group.engine, format: node.artifact_format ?? "markdown",
        content: run.stdout, baseSha, baseTreeSha, groupHash, inputIdentitySha, maxOutputBytes: node.max_output_bytes,
      });
      return {
        status: "READY_FOR_VERIFICATION", candidateSha: baseSha, candidateTreeSha: baseTreeSha,
        artifactPath: saved.artifactPath, artifactSha256: saved.sha256, inputIdentitySha, ...totals(),
      };
    });
  } catch (err) {
    const missing = notInstalled(err, { cwd: workDir });
    // A program with a path should be in the commit. One without should be on this computer
    if (missing && !node.argv[0].includes("/")) return { status: "ENVIRONMENT_FAILURE", problemCode: "environment", reason: missing.error, ...totals() };
    if (missing || (err as NodeJS.ErrnoException)?.code === "EACCES") return blocked(`'${node.argv[0]}' cannot be started: ${err instanceof Error ? err.message : String(err)}`);
    if (!(err instanceof RunError) || err.problem === "run-interrupted" || err.problem === "settings") throw err;
    if (err.problem === "environment") return { status: "ENVIRONMENT_FAILURE", problemCode: err.problem, reason: err.message, ...totals() };
    return blocked(err.message, err.problem);
  }
}
