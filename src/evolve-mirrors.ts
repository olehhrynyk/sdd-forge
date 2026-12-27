import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverProjects } from "./loader.ts";
import { COMPILE_MANIFEST } from "./managed-files.ts";
import { runCommand } from "./run-command.ts";

/**
 * Whether the files that `sdd compile` writes are what it would write, and nothing else. `compile --check` alone does not
 * say that: it sees neither a file that it never wrote, nor text around its block in `CLAUDE.md`. So this compiles once more
 * on top of the generated files of the base commit, in a temporary folder, and compares.
 *
 * The compiler of the worktree does it, because a change of `src/adapters/` changes what is right. It runs in a process of
 * its own (`evolve-mirrors-child.ts`): an agent may have written it.
 */

const CHILD_TIMEOUT_MS = 5 * 60_000;

export interface CompileJob {
  root: string;
  /** The files of the projects as they are in the base commit. */
  baseDir: string;
  projects: string[];
  out: string;
}
export interface CompileAnswer {
  /** What `compile --check` says, and why a project could not be compiled. */
  problems: string[];
  /** The write guard at the root of this repository: file -> content. */
  rootGuard: Record<string, string>;
}

/** Git with untouched output. Throws when it fails: a check that could not look must not pass. */
export function readGit(args: string[], cwd: string, over: { env?: Record<string, string>; stdin?: Uint8Array } = {}): Buffer {
  const proc = runCommand(["git", "-c", "core.quotepath=off", ...args], { cwd, env: { ...process.env, ...over.env }, stdin: over.stdin });
  if (proc.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${proc.stderr.toString().trim() || `exit code ${proc.exitCode}`}`);
  return proc.stdout;
}

/** Where `root` is in its repository: `prefix` is empty, or ends with a slash. */
export function placeInRepo(root: string): { top: string; prefix: string } {
  const line = (arg: string) => readGit(["rev-parse", arg], root).toString().replace(/\r?\n$/, "");
  return { top: line("--show-toplevel"), prefix: line("--show-prefix") };
}

/** Writes the files below `folders` as they are in `commit` to `<tmp>/tree`, without touching the index of the worktree. */
export function checkoutCommit(root: string, commit: string, folders: string[], tmp: string): string {
  const { top, prefix } = placeInRepo(root);
  const tree = path.join(tmp, "tree");
  fs.mkdirSync(tree, { recursive: true });
  if (folders.length === 0) return path.join(tree, prefix);
  const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
  readGit(["read-tree", commit], top, { env });
  const files = readGit(["ls-files", "-z", "--", ...folders.map((f) => `:(top,literal)${path.posix.join(prefix, f)}`)], top, { env });
  if (files.length > 0) readGit(["checkout-index", "-z", "--stdin", `--prefix=${tree}/`], top, { env, stdin: files });
  return path.join(tree, prefix);
}

export function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-evolve-check-")));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const holds = (rel: string, file: string) => rel === "." || file.startsWith(`${rel}/`);
const readIfThere = (file: string): Buffer | null => (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file) : null);
const sameFile = (a: Buffer | null, b: Buffer | null) => (a === null || b === null ? a === b : a.equals(b));

/** Empty when all is as it should be. `changedMirrors` are the generated files that differ from `baseSha`. */
export function checkCompiledArtifactsConformant(root: string, baseSha: string, changedMirrors: string[]): string[] {
  return withTempDir((tmp) => {
    const found = discoverProjects(root).map((p) => p.relPath);
    const baseDir = checkoutCommit(root, baseSha, found, tmp);
    // One that was never compiled has nothing to be compared with, unless somebody put such a file there
    const projects = found.filter(
      (rel) => [root, baseDir].some((dir) => fs.existsSync(path.join(dir, rel, COMPILE_MANIFEST))) || changedMirrors.some((file) => holds(rel, file)),
    );
    const ownCompiler = path.join(root, "src/compiler.ts");
    const compilerDir = fs.existsSync(ownCompiler) ? path.dirname(ownCompiler) : import.meta.dir;
    const job: CompileJob = { root, baseDir, projects, out: path.join(tmp, "answer.json") };
    const jobFile = path.join(tmp, "job.json");
    fs.writeFileSync(jobFile, JSON.stringify(job));
    const proc = runCommand([process.execPath, path.join(import.meta.dir, "evolve-mirrors-child.ts"), compilerDir, jobFile], { cwd: tmp, timeout: CHILD_TIMEOUT_MS });
    if (proc.exitCode !== 0 || !fs.existsSync(job.out)) {
      return [`The generated files could not be checked: ${proc.timedOut ? "it took too long" : proc.stderr.toString().trim().slice(-600) || "no answer"}`];
    }
    const answer = JSON.parse(fs.readFileSync(job.out, "utf8")) as CompileAnswer;
    const problems = [...answer.problems];

    const inProject = (file: string) => projects.some((rel) => holds(rel, file));
    for (const file of changedMirrors) {
      if (file in answer.rootGuard) continue;
      if (!inProject(file)) problems.push(`Generated file that no compile writes: ${file}`);
      else if (!sameFile(readIfThere(path.join(root, file)), readIfThere(path.join(baseDir, file)))) {
        problems.push(`Generated file is not what the compile writes, change its source in skills/, adapters/ or src/ instead: ${file}`);
      }
    }
    for (const [file, content] of Object.entries(answer.rootGuard)) {
      if (!sameFile(readIfThere(path.join(root, file)), Buffer.from(content))) problems.push(`Write guard at the root is out of date, run 'bun run guard': ${file}`);
    }
    return problems;
  });
}
