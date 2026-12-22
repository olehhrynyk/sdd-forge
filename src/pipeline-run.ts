import fs from "node:fs";
import path from "node:path";
import { addWorktree, git, hasCommits, newRunId } from "./evolve-branches.ts";
import { prepareWorktree } from "./factory/worktree.ts";
import { commandHint } from "./framework.ts";
import { readYamlFile } from "./loader.ts";
import { scanContentForSecrets } from "./secret-scanner.ts";
import { loadToolsManifest } from "./tools-runner.ts";
import type { SddConfig } from "./types.ts";

/**
 * Runs a data product's pipeline in a worktree of its own and keeps what it wrote on a branch of its own:
 *
 *   run/<product>-<date>-<time>-<id>
 *
 * So runs do not overwrite each other's results, and none changes the files someone is working on. These branches are kept
 * for looking at, not for merging.
 */
export interface PipelineRun {
  exitCode: number;
  /** Null when the run changed nothing. */
  branch: string | null;
  files: string[];
  /** Set when the folder of the run was kept, because it holds something that is not on the branch. */
  folder?: string;
  /** Why: a problem, or the ignored files in it. */
  notKept?: string;
}

/** Comes back by itself, or must never be committed. */
const NOT_A_RESULT = /(^|\/)(node_modules|\.venv|venv|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)\/|\.pyc$|(^|\/)\.env(\.[^/]*)?$|(^|\/)\.DS_Store$/;

const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);
const list = (files: string[]) => files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");

/** `.env` files are not in git, and pipelines read them. Returns the copies, which are deleted after the run. */
function lendEnvFiles(from: string, to: string): string[] {
  const names = fs.readdirSync(from).filter((name) => /^\.env(\.|$)/.test(name) && !fs.existsSync(path.join(to, name)));
  return names.map((name) => {
    const copy = path.join(to, name);
    fs.copyFileSync(path.join(from, name), copy);
    fs.chmodSync(copy, 0o600);
    return copy;
  });
}

async function runCommand(command: string, cwd: string): Promise<number> {
  const shell = process.platform === "win32" ? ["cmd", "/c", command] : ["sh", "-c", command];
  const proc = Bun.spawn(shell, { cwd, env: process.env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  // Ctrl+C reaches the pipeline as well. What it wrote until then is still worth keeping
  const onInterrupt = () => {};
  const onTerminate = () => proc.kill("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    return await proc.exited;
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
}

export async function runPipeline(
  rootDir: string,
  options: {
    /** Default: `pipeline_runner` in `.sdd/tools.yaml`. */
    command?: string;
    /** Branch or commit to start from, such as an earlier run. Default: the last commit here. */
    from?: string;
    onEvent?: (msg: string) => void;
  } = {},
): Promise<PipelineRun> {
  const root = path.resolve(rootDir);
  const { command: declared, outputs = [] } = loadToolsManifest(root)?.capabilities?.pipeline_runner ?? {};
  const command = (options.command ?? declared)?.trim();
  if (!command) throw new Error(commandHint('Say what to run: bun src/cli.ts pipeline "<command>". Or declare pipeline_runner in .sdd/tools.yaml.'));
  if (!hasCommits(root)) throw new Error("This needs a git repository with at least one commit.");
  const start = git(["rev-parse", "--verify", `${options.from ?? "HEAD"}^{commit}`], root);
  if (!start.ok) throw new Error(`No branch or commit '${options.from}'.`);

  const product = readYamlFile<SddConfig>(path.join(root, ".sdd/config.yaml")).project.id.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const branch = `run/${product}-${newRunId()}`;
  const uncommitted = lines(git(["status", "--porcelain", "--no-renames", "-uall", "--", "."], root).stdout).map((l) => l.replace(/^.{1,2} +/, ""));
  if (uncommitted.length > 0) options.onEvent?.(`Not part of this run, because it starts from a commit: your uncommitted ${list(uncommitted)}.`);

  const worktree = addWorktree(root, (folder) => ["--no-track", "-b", branch, folder, start.stdout], "sdd-run-");
  const top = git(["rev-parse", "--show-toplevel"], worktree.dir).stdout;
  const discard = () => {
    worktree.remove();
    git(["branch", "-D", branch], root);
  };

  let lent: string[] = [];
  let exitCode: number;
  const startedAt = Date.now();
  try {
    const problem = await prepareWorktree(root, worktree.dir, options.onEvent);
    if (problem) throw new Error(problem);
    const sourceTop = git(["rev-parse", "--show-toplevel"], root).stdout;
    lent = [...lendEnvFiles(root, worktree.dir), ...(worktree.dir === top ? [] : lendEnvFiles(sourceTop, top))];
    options.onEvent?.(`Running '${command}' on ${branch}.`);
    exitCode = await runCommand(command, worktree.dir);
  } catch (err) {
    discard();
    throw err;
  } finally {
    for (const file of lent) fs.rmSync(file, { force: true });
  }

  const results = outputs.filter((file) => fs.existsSync(path.join(worktree.dir, file)));
  if (results.length > 0) git(["add", "-f", "--", ...results], worktree.dir);
  try {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    // A command can carry a password, and a commit message is forever
    const shown = scanContentForSecrets("command", command).length > 0 ? "pipeline" : command.split("\n")[0];
    worktree.commit(`run(${product}): ${shown}\n\nExit code ${exitCode}, ${seconds} s. Started from ${options.from ?? git(["branch", "--show-current"], root).stdout} (${start.stdout.slice(0, 7)}).`);
  } catch (err) {
    return { exitCode, branch, files: [], folder: worktree.dir, notKept: err instanceof Error ? err.message : String(err) };
  }

  const files = lines(git(["diff", "--name-only", "--relative", start.stdout, "HEAD"], worktree.dir).stdout);
  const ignored = lines(git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory"], worktree.dir).stdout).filter((f) => !NOT_A_RESULT.test(f));
  if (ignored.length > 0) {
    return { exitCode, branch, files, folder: worktree.dir, notKept: `git ignores ${list(ignored)}. List them as outputs of pipeline_runner in .sdd/tools.yaml to keep them on the branch.` };
  }
  if (files.length === 0) {
    discard();
    return { exitCode, branch: null, files };
  }
  worktree.remove();
  return { exitCode, branch, files };
}
