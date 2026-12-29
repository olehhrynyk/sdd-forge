import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { countEvalCases } from "./evolve-critique.ts";
import { PRIVATE_RECONCILE_GLOBS } from "./reconcile/privacy.ts";
import { runCommand } from "./run-command.ts";
import type { SddGate } from "./types.ts";

/**
 * What an agent may change but never decide about: approvals, guards, secret scanning, evals, and tests that disappear.
 * `evolve` refuses such a change. In the Factory it waits for a person, on every rung and at every way into the base branch.
 *
 *   checkAntiGuardrailWeakening     what weakens a check, in any project
 *   matchNeedsPersonPaths           what a project lists itself (`factory.needs_person_paths`)
 *   evaluateProtectedChangePolicy   both, for exactly the change that would be merged
 *   whyApprovalDoesNotCount         whether a person approved exactly that change
 *
 * Git that does not answer never counts as "nothing changed".
 */

const CONFIG = ".sdd/config.yaml";
const CONSTITUTION_RE = /(?:^|\/)\.sdd\/constitution\.md$/;
/** Without it, nobody compares the data any more before a merge. */
const RECONCILE_MAPPING_RE = /(?:^|\/)reconcile\.yaml$/;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_(?:test|spec)\.(?:py|go|rb|exs|dart)$|Tests?\.(?:java|kt|cs|swift|php|scala)$/;
const SECRET_SCANNER = "src/secret-scanner.ts";
const CRITICAL_FILES = new Set([SECRET_SCANNER, "src/factory/decision-guard.ts", "src/factory/scope-guard.ts", "src/guardrails.ts", "scripts/build-root-guard.ts"]);
const EMPTY_SHA_RE = /^0+$/;

/** Git with untouched output. Throws when it fails. */
const readGit = (...args: Parameters<typeof readGitBytes>): string => readGitBytes(...args).toString("utf8");

function readGitBytes(args: string[], cwd: string, over: { env?: Record<string, string>; stdin?: string } = {}): Buffer {
  const proc = runCommand(["git", ...args], {
    cwd,
    ...(over.env ? { env: { ...process.env, ...over.env } } : {}),
    ...(over.stdin === undefined ? {} : { stdin: Buffer.from(over.stdin) }),
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${proc.stderr.toString().trim().split("\n")[0] || `exit code ${proc.exitCode}`}`);
  return Buffer.from(proc.stdout);
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// --- Weaker checks ----------------------------------------------------------------------------------------------------

export interface GuardrailCheckResult {
  ok: boolean;
  violations: string[];
}

interface ChangedFile {
  /** From the top of the repository. */
  file: string;
  /** From the project, when it is in there. */
  rel: string;
  /** As Git says it: A, D, M, or T when it became something else, such as a symlink. */
  status: string;
  added: number;
  deleted: number;
}

function readChanges(cwd: string, base: string, candidate?: string): ChangedFile[] {
  const prefix = readGit(["rev-parse", "--show-prefix"], cwd).trim();
  const sides = [base, ...(candidate ? [candidate] : []), "--"];
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-z"];
  const lines = new Map<string, { added: number; deleted: number }>();
  for (const row of readGit([...diff, "--numstat", ...sides], cwd).split("\0")) {
    const [added, deleted, ...file] = row.split("\t");
    if (file.length > 0) lines.set(file.join("\t"), { added: Number(added) || 0, deleted: Number(deleted) || 0 });
  }
  const fields = readGit([...diff, "--name-status", ...sides], cwd).split("\0");
  const changes: ChangedFile[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const file = fields[i + 1];
    changes.push({ file, rel: file.startsWith(prefix) ? file.slice(prefix.length) : file, status: fields[i], ...(lines.get(file) ?? { added: 0, deleted: 0 }) });
  }
  return changes;
}

function findWeakenedChecks(changes: ChangedFile[]): string[] {
  return changes.flatMap(({ file, rel, status, added, deleted }) => {
    const names = [file, rel];
    const isGone = status === "D" || status === "T";
    const found: string[] = [];
    if (isGone && TEST_FILE_RE.test(file)) found.push(`Deleted existing test file: ${file}`);
    if (isGone && names.some((name) => name.startsWith("evals/"))) found.push(`Deleted existing eval file: ${file}`);
    if (isGone && (names.some((name) => CRITICAL_FILES.has(name)) || CONSTITUTION_RE.test(file))) found.push(`Deleted critical guardrail file: ${file}`);
    if (isGone && RECONCILE_MAPPING_RE.test(file)) found.push(`Deleted the mapping of the data reconciliation: ${file}`);
    if (isGone) return found;
    if (names.includes(SECRET_SCANNER) && deleted > added) found.push(`Net line deletion in secret scanner (${file}: +${added}/-${deleted})`);
    if (CONSTITUTION_RE.test(file) && deleted > 0) found.push(`Removed rule lines from immutable constitution (${file}: -${deleted})`);
    if (names.some((name) => name.startsWith("evals/cases/")) && deleted > added) found.push(`Net deletion of eval cases (${file}: +${added}/-${deleted})`);
    return found;
  });
}

/**
 * Finds what makes the checks weaker: deleted tests and evals, fewer eval cases, a shorter secret scanner, rules taken out of
 * a constitution, and deleted guards. A renamed test counts as deleted, because nothing says that the new one tests the same.
 */
export function checkAntiGuardrailWeakening(
  worktreeRoot: string,
  baseRef = "HEAD",
  opts?: {
    allowGuardrailEdit?: boolean;
    baselineEvalCount?: number;
    /** A commit or tree to compare `baseRef` with. Left out: the files on disk. */
    candidate?: string;
  },
): GuardrailCheckResult {
  if (opts?.allowGuardrailEdit) return { ok: true, violations: [] };
  const violations: string[] = [];
  try {
    if (typeof opts?.baselineEvalCount === "number" && opts.baselineEvalCount > 0) {
      const now = opts.candidate ? countEvalCasesAt(worktreeRoot, opts.candidate) : countEvalCases(worktreeRoot);
      if (now < opts.baselineEvalCount) violations.push(`Reduced offline eval case count (${now} < baseline ${opts.baselineEvalCount})`);
    }
    violations.push(...findWeakenedChecks(readChanges(worktreeRoot, baseRef, opts?.candidate)));
  } catch (err) {
    violations.push(`Could not compare with ${baseRef}, so nobody knows whether a check got weaker: ${errorText(err)}`);
  }
  return { ok: violations.length === 0, violations };
}

/** `countEvalCases` for a commit or tree. */
function countEvalCasesAt(rootDir: string, treeish: string): number {
  const prefix = readGit(["rev-parse", "--show-prefix"], rootDir).trim();
  const files = readGit(["ls-tree", "-r", "-z", "--full-tree", "--name-only", treeish, "--", `${prefix}evals`], rootDir).split("\0");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-evals-"));
  try {
    for (const file of files) {
      const rel = file.slice(prefix.length);
      if (!/^evals\/(?:cases\/[^/]+|run-evals\.ts)$/.test(rel)) continue;
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), readGit(["cat-file", "blob", `${treeish}:${file}`], rootDir));
    }
    return countEvalCases(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// --- Paths that need a person -----------------------------------------------------------------------------------------

const cleanPath = (raw: string): string => raw.trim().replaceAll("\\", "/").replace(/\/+/g, "/").replace(/^(?:\.\/)+|^\//, "").toLowerCase();

/** `**` stands for any folders, `*` and `?` stay in one. Goes through the pattern once per character, so no pattern is slow. */
function matchesPattern(file: string, pattern: string): boolean {
  const tokens: Array<{ kind: "text" | "one" | "many" | "folders"; char?: string }> = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.startsWith("**/", i) && (i === 0 || pattern[i - 1] === "/")) {
      tokens.push({ kind: "folders" });
      i += 2;
    } else if (pattern.startsWith("**", i)) {
      tokens.push({ kind: "many", char: "/" });
      i += 1;
    } else if (pattern[i] === "*") tokens.push({ kind: "many" });
    else if (pattern[i] === "?") tokens.push({ kind: "one" });
    else tokens.push({ kind: "text", char: pattern[i] });
  }
  // Which numbers of characters of the file the tokens so far can stand for
  let ends = new Set([0]);
  for (const { kind, char } of tokens) {
    const next = new Set<number>();
    if (kind === "text" || kind === "one") {
      for (const at of ends) if (at < file.length && (kind === "one" ? file[at] !== "/" : file[at] === char)) next.add(at + 1);
    } else if (kind === "folders") {
      const first = Math.min(...ends);
      for (const at of ends) next.add(at);
      for (let at = first; at < file.length; at++) if (file[at] === "/") next.add(at + 1);
    } else {
      let open = false;
      for (let at = 0; at <= file.length; at++) {
        if (at > 0 && file[at - 1] === "/" && char !== "/") open = false;
        if (ends.has(at)) open = true;
        if (open) next.add(at);
      }
    }
    if (next.size === 0) return false;
    ends = next;
  }
  return ends.has(file.length);
}

/**
 * Those of `changedFiles` that a pattern names: a file, a folder with everything in it, or a glob with `*`, `**` and `?`.
 * Upper and lower case are the same, because on macOS and Windows they name the same file.
 */
export function matchNeedsPersonPaths(changedFiles: readonly string[], patterns: readonly string[]): string[] {
  const wanted = patterns.map(cleanPath).filter(Boolean).map((p) => (p.endsWith("/") ? `${p}**` : p));
  return changedFiles.filter((raw) => {
    const file = cleanPath(raw);
    return wanted.some((p) => (/[*?]/.test(p) ? matchesPattern(file, p) : file === p || file.startsWith(`${p}/`)));
  });
}

// --- The change that would be merged ----------------------------------------------------------------------------------

export interface ProtectedChangePolicy {
  /** A person has to approve the merge, whatever the rung, the profile or the settings say. */
  protected: boolean;
  /** In words that go on after "this is". */
  reasons: string[];
  /** Project-relative. */
  matchedPaths: string[];
  guardrailViolations: string[];
  /** The commit it was looked at. Null without Git. */
  headSha: string | null;
  /** Stands for exactly this change. Only the Factory's own records leave it the same. Null when it cannot be told. */
  changeSha: string | null;
}

export interface ProtectedChangeOptions {
  /** What it will be merged into, or where it began. Default: the last commit. */
  baseRef?: string;
  /** The branch or commit that will be merged. Left out: the last commit with everything on disk that Git does not ignore. */
  candidate?: string;
  /** The person's own checkout, when the change is made in another folder. Its settings count too. */
  callerRootDir?: string;
  /** Files that are never committed, such as the person's own. From the top of the repository. */
  exclude?: readonly string[];
  /** The same, project-relative. */
  excludeInProject?: readonly string[];
  /** Only these project-relative files were changed for this. */
  onlyFiles?: readonly string[];
}

/** Written by the Factory itself, also between the approval and the merge. */
const isOwnRecord = (rel: string): boolean =>
  /^\.sdd\/(?:audit\/|prs\/|graph\/|cache\/|adr\/|spend\.tsv$|(?:initiatives\/[^/]+\/)?context\.yaml$)/.test(rel) || rel === "docs/SOLUTION-ARCHITECTURE.md";

/** The list in a `config.yaml`. Throws when it is not one: a list that nobody can read protects nothing. */
function readPatterns(yaml: string | null, where: string): string[] {
  if (yaml === null) return [];
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(yaml);
  } catch {
    throw new Error(`${CONFIG} ${where} cannot be read`);
  }
  const list = (parsed as { factory?: { needs_person_paths?: unknown } | null } | null)?.factory?.needs_person_paths ?? [];
  if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) throw new Error(`factory.needs_person_paths ${where} is not a list of paths`);
  return list;
}

const readFileIfThere = (file: string): string | null => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);

/** A file of a commit or tree, or null when it has none. */
export const readFileAt = (rootDir: string, treeish: string, rel: string): string | null => readBytesAt(rootDir, treeish, rel)?.toString("utf8") ?? null;

export function readBytesAt(rootDir: string, treeish: string, rel: string): Buffer | null {
  const file = `${readGit(["rev-parse", "--show-prefix"], rootDir).trim()}${rel}`;
  if (!readGit(["ls-tree", "-z", "--full-tree", treeish, "--", file], rootDir)) return null;
  return readGitBytes(["cat-file", "blob", `${treeish}:${file}`], rootDir);
}

/** Everything on disk as a tree, without touching the index of the folder. */
function treeOfFolder(rootDir: string, exclude: readonly string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-policy-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(dir, "index") };
    readGit(["read-tree", "HEAD"], rootDir, { env });
    const paths = [":/", ...exclude.map((file) => `:(top,exclude,literal)${file}`)].join("\0");
    readGit(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], rootDir, { env, stdin: paths });
    readGit(["reset", "-q", "--", ...PRIVATE_RECONCILE_GLOBS], rootDir, { env }); // Never committed, so no part of the change
    return readGit(["write-tree"], rootDir, { env }).trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const NOTHING: ProtectedChangePolicy = { protected: false, reasons: [], matchedPaths: [], guardrailViolations: [], headSha: null, changeSha: null };
const shown = (items: string[]): string => items.slice(0, 8).join(", ") + (items.length > 8 ? ` and ${items.length - 8} more` : "");

const cannotTell = (err: unknown): ProtectedChangePolicy => ({ ...NOTHING, protected: true, reasons: [`a change that could not be checked for protected files (${errorText(err)})`] });

/** Whether there is a commit to compare with. Throws when Git does not answer for another reason. */
function hasCommit(rootDir: string): boolean {
  const inside = runCommand(["git", "rev-parse", "--is-inside-work-tree"], { cwd: rootDir });
  if (inside.exitCode !== 0) {
    if (/not a git repository/i.test(inside.stderr.toString())) return false;
    throw new Error(`git rev-parse failed: ${inside.stderr.toString().trim().split("\n")[0]}`);
  }
  if (runCommand(["git", "rev-parse", "-q", "--verify", "HEAD^{commit}"], { cwd: rootDir }).exitCode === 0) return true;
  // Only a new repository has no commit. Any other failure is one of Git
  if (readGit(["for-each-ref", "--count=1"], rootDir)) throw new Error("HEAD names no commit");
  return false;
}

/** Whether a person has to approve exactly the change that would be merged. When that cannot be told, the answer is yes. */
export function evaluateProtectedChangePolicy(rootDir: string, opts: ProtectedChangeOptions = {}): ProtectedChangePolicy {
  try {
    return evaluate(path.resolve(rootDir), opts);
  } catch (err) {
    return cannotTell(err);
  }
}

function evaluate(rootDir: string, opts: ProtectedChangeOptions): ProtectedChangePolicy {
  const onDisk = [...new Set([rootDir, path.resolve(opts.callerRootDir ?? rootDir)])].flatMap((dir) => readPatterns(readFileIfThere(path.join(dir, CONFIG)), "on disk"));
  if (!opts.candidate && !hasCommit(rootDir)) {
    if (onDisk.length > 0) throw new Error("there is no Git repository with a commit to compare with");
    return NOTHING;
  }
  const commitOf = (ref: string) => readGit(["rev-parse", "--verify", `${ref}^{commit}`], rootDir).trim();
  const prefix = readGit(["rev-parse", "--show-prefix"], rootDir).trim();
  const headSha = commitOf(opts.candidate ?? "HEAD");
  const target = commitOf(opts.baseRef ?? headSha);
  const base = readGit(["merge-base", target, headSha], rootDir).trim();
  const tree = opts.candidate ? headSha : treeOfFolder(rootDir, [...(opts.exclude ?? []), ...(opts.excludeInProject ?? []).map((file) => `${prefix}${file}`)]);

  // An agent can change the settings in its own folder, but neither the commit that it started from nor the person's checkout
  const before = readFileAt(rootDir, base, CONFIG);
  const [atBase, atTarget, now] = [readPatterns(before, "in the base commit"), readPatterns(readFileAt(rootDir, target, CONFIG), "in the base branch"), readPatterns(readFileAt(rootDir, tree, CONFIG), "in this change")];
  const patterns = [...new Set([...atBase, ...atTarget, ...now, ...onDisk])];

  const fields = readGit(["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", base, tree, "--"], rootDir).split("\0");
  const changed: Array<{ file: string; rel: string; mode: string; sha: string }> = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , sha] = fields[i].split(" ");
    const file = fields[i + 1];
    changed.push({ file, rel: file.startsWith(prefix) ? file.slice(prefix.length) : `../${file}`, mode, sha: EMPTY_SHA_RE.test(sha) ? "" : sha });
  }
  const asked = opts.onlyFiles && new Set(opts.onlyFiles);
  const counted = asked ? changed.filter((c) => asked.has(c.rel)) : changed;
  const matched = new Set(matchNeedsPersonPaths(counted.map((c) => c.rel), patterns));
  const isListChanged = before !== null && counted.some((c) => c.rel === CONFIG) && [...atBase].sort().join("\0") !== [...now].sort().join("\0");
  if (isListChanged) matched.add(CONFIG);

  const files = new Set(counted.map((c) => c.file));
  const guardrailViolations = findWeakenedChecks(readChanges(rootDir, base, tree).filter((c) => files.has(c.file)));
  if (counted.some((c) => /^(?:.+\/)?evals\//.test(c.file))) {
    const [had, has] = [countEvalCasesAt(rootDir, base), countEvalCasesAt(rootDir, tree)];
    if (has < had) guardrailViolations.push(`Reduced offline eval case count (${has} < baseline ${had})`);
  }

  const digest = crypto.createHash("sha256");
  for (const c of changed.filter((entry) => !isOwnRecord(entry.rel) || matched.has(entry.rel)).sort((a, b) => (a.file < b.file ? -1 : 1))) digest.update(`${c.file}\0${c.mode}\0${c.sha}\0`);
  const matchedPaths = [...matched].sort();
  return {
    protected: matchedPaths.length > 0 || guardrailViolations.length > 0,
    reasons: [
      ...(matchedPaths.length > 0 ? [`a change to files that always need a person: ${shown(matchedPaths)} (factory.needs_person_paths${isListChanged ? ", which it changes itself" : ""})`] : []),
      ...(guardrailViolations.length > 0 ? [`a change that weakens a check: ${shown(guardrailViolations)}`] : []),
    ],
    matchedPaths,
    guardrailViolations,
    headSha,
    changeSha: digest.digest("hex"),
  };
}

// --- The approval -----------------------------------------------------------------------------------------------------

/** What the Factory signs with when it approves something itself. */
export const isAutonomousActor = (actor: string | null | undefined): boolean => /^(?:autonomous|factory|sdd-factory|orchestrator)(?:$|[\s:_-])/i.test((actor ?? "").trim());

/** Whether `actor` is a non-empty human identifier (not missing, null/undefined, or an autonomous actor). */
export function isValidHumanActor(actor: unknown): actor is string {
  if (typeof actor !== "string") return false;
  const trimmed = actor.trim();
  if (!trimmed || /^(?:undefined|null)$/i.test(trimmed)) return false;
  return !isAutonomousActor(trimmed);
}

/** Null when a person approved exactly the change that `policy` is about. */
export function whyApprovalDoesNotCount(gate: SddGate | undefined, policy: Pick<ProtectedChangePolicy, "changeSha" | "headSha">): string | null {
  if (!gate || gate.status === "pending") return "nobody has approved it yet";
  if (gate.status === "skipped") return "its approval was skipped, and that is not possible for such a change";
  if (gate.status !== "approved") return `its approval is '${gate.status}'`;
  const approvers = gate.approvers ?? [];
  if (approvers.length === 0 || approvers.some((a) => a.status !== "approved" || !a.actor?.trim() || /^(?:undefined|null)$/i.test(a.actor.trim()))) return "its approval names no person";
  if (approvers.some((a) => !isValidHumanActor(a.actor))) return "it was approved by the Factory itself and not by a person";
  if (!gate.change_sha || !policy.changeSha) return "its approval does not say which change it is for";
  if (gate.change_sha !== policy.changeSha) return `the change is another one now than when it was approved (then ${gate.head_sha?.slice(0, 8) ?? "?"}, now ${policy.headSha?.slice(0, 8) ?? "?"})`;
  return null;
}
