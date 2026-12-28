import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rootGuardFiles as trustedRootGuardFiles } from "../scripts/build-root-guard.ts";
import { discoverProjects } from "./loader.ts";
import { COMPILE_MANIFEST } from "./managed-files.ts";
import { runCommand } from "./run-command.ts";

/**
 * Whether the files that `sdd compile` writes are what it would write, and nothing else. `compile --check` alone does not
 * say that: it sees neither a file that it never wrote, nor text around its block in `CLAUDE.md`. So this compiles once more
 * on top of the generated files of the base commit, in a temporary folder, and compares.
 *
 * The child process runs ONLY against an isolated copy of the candidate (never the live worktree, with scrubbed env), and
 * uses the trusted host compiler unless the diff itself modifies the compiler/adapters/root-guard script. Generated root
 * guard paths are independently constrained by the trusted host allowlist.
 */

const CHILD_TIMEOUT_MS = 5 * 60_000;
export const TRUSTED_ROOT_GUARD_PATHS: ReadonlySet<string> = new Set(Object.keys(trustedRootGuardFiles()));

export interface CompileJob {
  /** Isolated temp snapshot of the candidate tree (NEVER the live worktree). */
  candidateDir: string;
  /** The files of the projects as they are in the base commit. */
  baseDir: string;
  projects: string[];
  /** Path to the root-guard script to evaluate (trusted host or isolated candidate copy). */
  guardScript: string | null;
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

/** Reads every generated artifact path recorded in trusted base `.sdd/.compile-manifest.json` files at `baseSha`. */
export function baseCompiledManifestPaths(root: string, baseSha: string): Set<string> {
  const out = new Set<string>();
  const { top, prefix } = placeInRepo(root);
  const treeFiles = readGit(["ls-tree", "-r", "-z", "--name-only", baseSha], top).toString().split("\0").filter(Boolean);
  for (const full of treeFiles) {
    if (!full.startsWith(prefix)) continue;
    const rel = full.slice(prefix.length);
    if (rel !== COMPILE_MANIFEST && !rel.endsWith(`/${COMPILE_MANIFEST}`)) continue;
    out.add(rel.toLowerCase());
    const projectPrefix = rel === COMPILE_MANIFEST ? "" : rel.slice(0, -COMPILE_MANIFEST.length);
    try {
      const parsed = JSON.parse(readGit(["show", `${baseSha}:${full}`], top).toString("utf8")) as {
        files?: unknown;
        hashes?: Record<string, unknown>;
        merged?: Record<string, unknown>;
      };
      const addRel = (entry: unknown) => {
        if (typeof entry !== "string" || !entry.trim()) return;
        const clean = entry.trim().replaceAll("\\", "/").replace(/^\.\//, "");
        out.add(`${projectPrefix}${clean}`.toLowerCase());
      };
      if (Array.isArray(parsed.files)) {
        for (const item of parsed.files) {
          addRel(typeof item === "string" ? item : (item as { path?: unknown } | null)?.path);
        }
      }
      if (parsed.hashes && typeof parsed.hashes === "object") {
        for (const key of Object.keys(parsed.hashes)) addRel(key);
      }
      if (parsed.merged && typeof parsed.merged === "object") {
        for (const key of Object.keys(parsed.merged)) addRel(key);
      }
    } catch {
      // Malformed base manifest; static generated patterns still apply
    }
  }
  return out;
}

export function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-evolve-check-")));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function copyCandidateSnapshot(root: string, dest: string): void {
  fs.cpSync(root, dest, {
    recursive: true,
    dereference: false,
    filter: (src) => {
      const rel = path.relative(root, src);
      if (!rel) return true;
      const top = rel.split(path.sep)[0];
      if (top === ".git" || top === "node_modules") return false;
      const st = fs.lstatSync(src, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) return false;
      return true;
    },
  });
}

const holds = (rel: string, file: string) => rel === "." || file.startsWith(`${rel}/`);
/** A project at the top holds every file, but a file belongs to the innermost one: `data-products/x/CLAUDE.md` is not of the framework. */
const ownerOf = (projects: string[], file: string) => projects.filter((rel) => holds(rel, file)).sort((a, b) => Number(b !== ".") * b.length - Number(a !== ".") * a.length)[0];
const readIfThere = (file: string): Buffer | null => (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file) : null);
const sameFile = (a: Buffer | null, b: Buffer | null) => (a === null || b === null ? a === b : a.equals(b));

/** Empty when all is as it should be. `changedMirrors` are the generated files that differ from `baseSha`. */
export function checkCompiledArtifactsConformant(
  root: string,
  baseSha: string,
  changedMirrors: string[],
  opts: { compilerChanged?: boolean } = {},
): string[] {
  return withTempDir((tmp) => {
    const candidateDir = path.join(tmp, "candidate");
    copyCandidateSnapshot(root, candidateDir);
    const found = discoverProjects(candidateDir).map((p) => p.relPath);
    const baseDir = checkoutCommit(root, baseSha, found, tmp);
    // One that was never compiled has nothing to be compared with, unless somebody put such a file there. The framework itself
    // is a project too, but `compile` writes nothing at its top: the files there are ours, or those of the root guard
    const projects = found.filter(
      (rel) => [candidateDir, baseDir].some((dir) => fs.existsSync(path.join(dir, rel, COMPILE_MANIFEST))) || (rel !== "." && changedMirrors.some((file) => ownerOf(found, file) === rel)),
    );
    const hasOwnCompiler = fs.existsSync(path.join(candidateDir, "src/compiler.ts"));
    const useCandidateCompiler = Boolean(opts.compilerChanged && hasOwnCompiler);
    const candidateGuard = path.join(candidateDir, "scripts/build-root-guard.ts");
    const hasRootGuardScript = fs.existsSync(candidateGuard);
    const trustedGuard = path.resolve(import.meta.dir, "../scripts/build-root-guard.ts");
    if (hasOwnCompiler && !useCandidateCompiler) {
      // Overlay the TRUSTED host compiler (and root guard script if present) onto the isolated candidate copy
      // so `FRAMEWORK_ROOT` resolves to `candidateDir` while never executing untrusted worktree code.
      fs.rmSync(path.join(candidateDir, "src"), { recursive: true, force: true });
      fs.cpSync(import.meta.dir, path.join(candidateDir, "src"), { recursive: true, dereference: false });
      if (hasRootGuardScript && fs.existsSync(trustedGuard)) {
        fs.mkdirSync(path.dirname(candidateGuard), { recursive: true });
        fs.cpSync(trustedGuard, candidateGuard);
      }
    }
    const compilerDir = hasOwnCompiler ? path.join(candidateDir, "src") : import.meta.dir;
    const guardScript = !hasRootGuardScript
      ? null
      : opts.compilerChanged
        ? candidateGuard
        : fs.existsSync(trustedGuard)
          ? trustedGuard
          : null;

    const job: CompileJob = { candidateDir, baseDir, projects, guardScript, out: path.join(tmp, "answer.json") };
    const jobFile = path.join(tmp, "job.json");
    fs.writeFileSync(jobFile, JSON.stringify(job));
    const isolatedEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: tmp,
      TMPDIR: tmp,
      NO_COLOR: "1",
    };
    const proc = runCommand([process.execPath, path.join(import.meta.dir, "evolve-mirrors-child.ts"), compilerDir, jobFile], {
      cwd: tmp,
      env: isolatedEnv,
      timeout: CHILD_TIMEOUT_MS,
    });
    if (proc.exitCode !== 0 || !fs.existsSync(job.out)) {
      return [`The generated files could not be checked: ${proc.timedOut ? "it took too long" : proc.stderr.toString().trim().slice(-600) || "no answer"}`];
    }
    const answer = JSON.parse(fs.readFileSync(job.out, "utf8")) as CompileAnswer;
    const problems = [...answer.problems];

    // Independently constrain candidate-returned rootGuard paths to the trusted host allowlist!
    const validRootGuard: Record<string, string> = {};
    for (const [file, content] of Object.entries(answer.rootGuard)) {
      if (!TRUSTED_ROOT_GUARD_PATHS.has(file)) {
        problems.push(`Unauthorized generated root guard path returned by compiler: ${file}`);
        continue;
      }
      if (typeof content !== "string") {
        problems.push(`Invalid generated root guard content for: ${file}`);
        continue;
      }
      validRootGuard[file] = content;
    }

    const inProject = (file: string) => projects.includes(ownerOf(found, file));
    for (const file of changedMirrors) {
      if (file in validRootGuard) continue;
      if (!inProject(file)) problems.push(`Generated file that no compile writes: ${file}`);
      else if (!sameFile(readIfThere(path.join(root, file)), readIfThere(path.join(baseDir, file)))) {
        problems.push(`Generated file is not what the compile writes, change its source in skills/, adapters/ or src/ instead: ${file}`);
      }
    }
    for (const [file, content] of Object.entries(validRootGuard)) {
      if (!sameFile(readIfThere(path.join(root, file)), Buffer.from(content))) problems.push(`Write guard at the root is out of date, run 'bun run guard': ${file}`);
    }
    return problems;
  });
}
